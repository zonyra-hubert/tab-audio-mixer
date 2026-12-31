// The audio engine. Finds apps that play sound, and mixes the ones it is told to:
//
//   app > virtual sink > filter (dsp.c) > one or more real devices
//
// The app is moved to the virtual sink by setting its target in PipeWire's metadata, which is what
// the system's sound settings do too. If this process dies, its virtual sinks go with it and the
// session manager sends the apps back to the default device.
//
// Commands arrive on stdin, one per line, with tabs between fields. Events leave on stdout, one
// JSON object per line. See handle_command() and emit_state(). When stdin closes, every app gets
// its own output back and the engine exits.
#include "dsp.h"
#include <errno.h>
#include <inttypes.h>
#include <locale.h>
#include <math.h>
#include <pipewire/extensions/metadata.h>
#include <pipewire/filter.h>
#include <pipewire/pipewire.h>
#include <signal.h>
#include <spa/utils/json.h>
#include <spa/utils/result.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define OWN_PREFIX "tab-audio-mixer."

#define SYNC_DELAY_MS 15
#define METER_MS 33
#define DUCK_MS 50
/** How long an app has to move back to its own output before its virtual sink goes away. */
#define RELEASE_MS 400
/** Older meter readings mean the app has stopped sending sound. */
#define STALE_MS 300

#define SPEECH_DB -35
/** Speech must last longer than this before anything ducks. */
#define SPEECH_HOLD_MS 200
/** One quiet reading between syllables is normal. */
#define SPEECH_GAP_MS 120
#define DUCK_RELEASE_MS 1200

enum kind { KIND_OTHER, KIND_PLAYBACK, KIND_CAPTURE, KIND_DEVICE };

struct client {
	struct spa_list link;
	uint32_t id;
	char *app, *binary;
};

struct node {
	struct spa_list link;
	uint32_t id, client_id;
	uint64_t serial;
	enum kind kind;
	struct pw_proxy *proxy;
	struct spa_hook listener;
	bool ready, running, hidden;
	char *name, *description, *app, *binary, *pid, *icon, *title;
	char *target; // metadata "target.object"
	// Playback only: the target to put back, and whether it was changed.
	char *old_target;
	bool moved;
};

struct port {
	struct spa_list link;
	uint32_t id, node_id;
	bool input;
	char channel[16];
};

struct wire {
	struct spa_list link;
	uint32_t out, in, device_id; // device_id is SPA_ID_INVALID for sink > filter
	struct pw_proxy *proxy;
	struct spa_hook proxy_listener, link_listener;
	bool active, failed, wanted;
};

/** Everything that exists only while an app is mixed. */
struct mix {
	struct app *app;
	struct dsp dsp;
	struct pw_proxy *sink;
	struct spa_hook sink_listener;
	uint32_t sink_id;
	struct pw_filter *filter;
	struct spa_hook filter_listener;
	void *in[2], *out[2];
	struct spa_list wires;
	int64_t release_at;
	// Meter and speech detection
	unsigned seen_blocks;
	int64_t seen_at, speech_since, loud_at;
};

struct app {
	struct spa_list link;
	int id;
	char *key, *binary, *icon;
	struct mix *mix;
	bool priority;
	float gain;
	bool muted, night;
	int eq;
	bool all_outputs;
	char **outputs; // device names, NULL-terminated. NULL means the system default.
};

static struct pw_main_loop *main_loop;
static struct pw_loop *loop;
static struct pw_core *core;
static struct pw_registry *registry;
static struct pw_metadata *metadata;
static uint32_t metadata_id = SPA_ID_INVALID;
static struct spa_hook core_listener, registry_listener, metadata_listener;
static struct spa_source *sync_timer, *meter_timer, *duck_timer;
static struct spa_list clients, nodes, ports, apps;
static char *default_device;
static int next_app_id = 1;
static bool sync_armed, quitting, started, meters, auto_duck = true, ducking;
static int start_seq = -1;
static int64_t last_speech;
static int exit_code;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

static int64_t now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

static void arm(struct spa_source *timer, int first_ms, int every_ms)
{
	struct timespec first = { first_ms / 1000, first_ms % 1000 * 1000000L };
	struct timespec every = { every_ms / 1000, every_ms % 1000 * 1000000L };
	pw_loop_update_timer(loop, timer, &first, &every, false);
}

/** Many events arrive together, so the work is done once, shortly after the first. */
static void changed(void)
{
	if (sync_armed)
		return;
	sync_armed = true;
	arm(sync_timer, SYNC_DELAY_MS, 0);
}

static bool same(const char *a, const char *b)
{
	return a == b || (a && b && strcmp(a, b) == 0);
}

static void replace(char **slot, const char *value)
{
	if (same(*slot, value))
		return;
	free(*slot);
	*slot = value ? strdup(value) : NULL;
}

static void print_json(const char *s)
{
	if (!s) {
		fputs("null", stdout);
		return;
	}
	putchar('"');
	for (const unsigned char *c = (const unsigned char *)s; *c; c++) {
		if (*c == '"' || *c == '\\')
			printf("\\%c", *c);
		else if (*c < 0x20)
			printf("\\u%04x", *c);
		else
			putchar(*c);
	}
	putchar('"');
}

static void emit_error(const struct app *app, const char *message)
{
	printf("{\"type\":\"error\",\"app\":%d,\"message\":", app ? app->id : 0);
	print_json(message);
	puts("}");
	fflush(stdout);
}

static struct node *find_node(uint32_t id)
{
	struct node *n;
	spa_list_for_each(n, &nodes, link)
		if (n->id == id)
			return n;
	return NULL;
}

static struct client *find_client(uint32_t id)
{
	struct client *c;
	spa_list_for_each(c, &clients, link)
		if (c->id == id)
			return c;
	return NULL;
}

static bool is_own(const struct node *n)
{
	return n->name && spa_strstartswith(n->name, OWN_PREFIX);
}

static const char *node_app(const struct node *n)
{
	const struct client *c = find_client(n->client_id);
	if (n->app)
		return n->app;
	if (c && c->app)
		return c->app;
	return n->description ? n->description : n->name;
}

static struct app *find_app(const char *key)
{
	struct app *a;
	spa_list_for_each(a, &apps, link)
		if (same(a->key, key))
			return a;
	return NULL;
}

static bool belongs(const struct node *n, const struct app *a)
{
	return n->kind == KIND_PLAYBACK && n->ready && !n->hidden && same(node_app(n), a->key);
}

/** Whether the app is recording, which for an app that also plays sound means a call. */
static bool is_capturing(const struct app *a)
{
	struct node *in, *out;
	spa_list_for_each(in, &nodes, link) {
		if (in->kind != KIND_CAPTURE || !in->ready || in->hidden || !in->running)
			continue;
		if (same(node_app(in), a->key))
			return true;
		// Browsers name their recording side differently ("Chromium input").
		spa_list_for_each(out, &nodes, link)
			if (belongs(out, a) && in->pid && same(in->pid, out->pid) && same(in->binary, out->binary))
				return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// Mixing one app
// ---------------------------------------------------------------------------

static void on_process(void *data, struct spa_io_position *position)
{
	struct mix *m = data;
	if (!position)
		return;
	const uint32_t frames = position->clock.duration;
	float silence[2][64] = { 0 }, trash[2][64];
	const float *in[2];
	float *out[2];
	for (int ch = 0; ch < 2; ch++) {
		in[ch] = pw_filter_get_dsp_buffer(m->in[ch], frames);
		out[ch] = pw_filter_get_dsp_buffer(m->out[ch], frames);
	}
	if (position->clock.rate.denom)
		dsp_set_rate(&m->dsp, position->clock.rate.denom);
	// A port without a buffer is not connected. Work in small pieces so stand-ins stay small.
	for (uint32_t at = 0; at < frames; at += 64) {
		const float *i[2];
		float *o[2];
		for (int ch = 0; ch < 2; ch++) {
			i[ch] = in[ch] ? in[ch] + at : silence[ch];
			o[ch] = out[ch] ? out[ch] + at : trash[ch];
		}
		dsp_process(&m->dsp, i, o, SPA_MIN(64u, frames - at));
	}
}

static void on_filter_state(void *data, enum pw_filter_state old, enum pw_filter_state state, const char *error)
{
	struct mix *m = data;
	if (state == PW_FILTER_STATE_ERROR)
		emit_error(m->app, error ? error : "The audio filter stopped.");
	changed();
}

static const struct pw_filter_events filter_events = {
	PW_VERSION_FILTER_EVENTS,
	.process = on_process,
	.state_changed = on_filter_state,
};

static void on_sink_bound(void *data, uint32_t id)
{
	((struct mix *)data)->sink_id = id;
	changed();
}

static void on_sink_error(void *data, int seq, int res, const char *message)
{
	emit_error(((struct mix *)data)->app, message);
}

static const struct pw_proxy_events sink_events = {
	PW_VERSION_PROXY_EVENTS,
	.bound = on_sink_bound,
	.error = on_sink_error,
};

/** Kept the same between runs, so the session manager can send a returning app straight here. */
static void sink_name(const struct app *a, char *out, size_t size)
{
	uint32_t hash = 2166136261u;
	for (const char *c = a->key; *c; c++)
		hash = (hash ^ (unsigned char)*c) * 16777619u;
	snprintf(out, size, OWN_PREFIX "sink-%08x", hash);
}

static void apply_settings(struct app *a)
{
	if (!a->mix)
		return;
	struct dsp *d = &a->mix->dsp;
	atomic_store(&d->gain, a->gain);
	atomic_store(&d->muted, a->muted);
	atomic_store(&d->night, a->night);
	atomic_store(&d->eq, a->eq);
	atomic_store(&d->ducked, ducking && !a->priority);
}

static void start_mix(struct app *a)
{
	if (a->mix) {
		a->mix->release_at = 0;
		return;
	}
	struct mix *m = calloc(1, sizeof *m);
	m->app = a;
	m->sink_id = SPA_ID_INVALID;
	spa_list_init(&m->wires);
	dsp_init(&m->dsp, 48000, ducking && !a->priority);
	a->mix = m;
	apply_settings(a);

	char name[64], label[256];
	sink_name(a, name, sizeof name);
	snprintf(label, sizeof label, "Tab Audio Mixer: %s", a->key);

	// "Internal" keeps the sink out of the system's list of output devices.
	struct pw_properties *props = pw_properties_new(
		"factory.name", "support.null-audio-sink", PW_KEY_NODE_NAME, name, PW_KEY_NODE_DESCRIPTION, label,
		PW_KEY_MEDIA_CLASS, "Audio/Sink/Internal", "audio.position", "[ FL FR ]", PW_KEY_NODE_VIRTUAL, "true",
		"monitor.channel-volumes", "false", "priority.session", "0", PW_KEY_OBJECT_LINGER, "false", NULL);
	m->sink = pw_core_create_object(core, "adapter", PW_TYPE_INTERFACE_Node, PW_VERSION_NODE, &props->dict, 0);
	pw_properties_free(props);
	pw_proxy_add_listener(m->sink, &m->sink_listener, &sink_events, m);

	// Passive: a quiet app must not keep its devices awake.
	m->filter = pw_filter_new(core, label,
				  pw_properties_new(PW_KEY_NODE_NAME, OWN_PREFIX "filter", PW_KEY_NODE_DESCRIPTION, label,
						    PW_KEY_MEDIA_TYPE, "Audio", PW_KEY_MEDIA_CATEGORY, "Filter",
						    PW_KEY_MEDIA_ROLE, "DSP", PW_KEY_NODE_PASSIVE, "true", NULL));
	pw_filter_add_listener(m->filter, &m->filter_listener, &filter_events, m);
	static const char *const channels[2] = { "FL", "FR" };
	for (int i = 0; i < 4; i++) {
		const bool input = i < 2;
		char port[16];
		snprintf(port, sizeof port, "%s_%s", input ? "in" : "out", channels[i % 2]);
		void *handle = pw_filter_add_port(
			m->filter, input ? PW_DIRECTION_INPUT : PW_DIRECTION_OUTPUT, PW_FILTER_PORT_FLAG_MAP_BUFFERS, sizeof(int),
			pw_properties_new(PW_KEY_FORMAT_DSP, "32 bit float mono audio", PW_KEY_PORT_NAME, port,
					  PW_KEY_AUDIO_CHANNEL, channels[i % 2], NULL),
			NULL, 0);
		*(input ? &m->in[i] : &m->out[i - 2]) = handle;
	}
	if (pw_filter_connect(m->filter, PW_FILTER_FLAG_RT_PROCESS, NULL, 0) < 0)
		emit_error(a, "Could not start the audio filter.");
}

static void drop_wire(struct wire *w)
{
	spa_list_remove(&w->link);
	if (w->proxy) {
		spa_hook_remove(&w->proxy_listener);
		spa_hook_remove(&w->link_listener);
		pw_proxy_destroy(w->proxy);
	}
	free(w);
}

static void stop_mix(struct app *a)
{
	struct mix *m = a->mix;
	struct wire *w, *next;
	spa_list_for_each_safe(w, next, &m->wires, link)
		drop_wire(w);
	spa_hook_remove(&m->filter_listener);
	pw_filter_destroy(m->filter);
	spa_hook_remove(&m->sink_listener);
	pw_proxy_destroy(m->sink);
	free(m);
	a->mix = NULL;
}

// ---------------------------------------------------------------------------
// Links between nodes
// ---------------------------------------------------------------------------

static void on_link_info(void *data, const struct pw_link_info *info)
{
	struct wire *w = data;
	if (info->state == PW_LINK_STATE_ERROR && !w->failed) {
		fprintf(stderr, "link failed: %s\n", info->error ? info->error : "unknown");
		w->failed = true;
		changed();
	} else if (info->state >= PW_LINK_STATE_PAUSED && !w->active) {
		w->active = true;
		changed();
	}
}

static const struct pw_link_events link_events = { PW_VERSION_LINK_EVENTS, .info = on_link_info };

static void on_link_removed(void *data)
{
	struct wire *w = data;
	w->failed = true; // swept once its ports are gone
	changed();
}

static void on_link_error(void *data, int seq, int res, const char *message)
{
	fprintf(stderr, "link error: %s\n", message);
	on_link_removed(data);
}

static const struct pw_proxy_events link_proxy_events = {
	PW_VERSION_PROXY_EVENTS,
	.removed = on_link_removed,
	.error = on_link_error,
};

static void want_wire(struct mix *m, uint32_t out, uint32_t in, uint32_t device_id)
{
	struct wire *w;
	spa_list_for_each(w, &m->wires, link) {
		if (w->out == out && w->in == in) {
			w->wanted = true;
			return;
		}
	}
	w = calloc(1, sizeof *w);
	w->out = out;
	w->in = in;
	w->device_id = device_id;
	w->wanted = true;
	spa_list_append(&m->wires, &w->link);
	struct pw_properties *props = pw_properties_new(NULL, NULL);
	pw_properties_setf(props, PW_KEY_LINK_OUTPUT_PORT, "%u", out);
	pw_properties_setf(props, PW_KEY_LINK_INPUT_PORT, "%u", in);
	w->proxy = pw_core_create_object(core, "link-factory", PW_TYPE_INTERFACE_Link, PW_VERSION_LINK, &props->dict, 0);
	pw_properties_free(props);
	pw_proxy_add_listener(w->proxy, &w->proxy_listener, &link_proxy_events, w);
	pw_proxy_add_object_listener(w->proxy, &w->link_listener, &link_events, w);
}

/** Finds the left and right port of a node. A mono device has one port for both. */
static bool find_pair(uint32_t node_id, bool input, uint32_t pair[2])
{
	struct port *p;
	uint32_t first = SPA_ID_INVALID, second = SPA_ID_INVALID;
	pair[0] = pair[1] = SPA_ID_INVALID;
	spa_list_for_each(p, &ports, link) {
		if (p->node_id != node_id || p->input != input)
			continue;
		if (same(p->channel, "FL"))
			pair[0] = p->id;
		else if (same(p->channel, "FR"))
			pair[1] = p->id;
		if (first == SPA_ID_INVALID)
			first = p->id;
		else if (second == SPA_ID_INVALID)
			second = p->id;
	}
	if (pair[0] != SPA_ID_INVALID && pair[1] != SPA_ID_INVALID)
		return true;
	pair[0] = first;
	pair[1] = second != SPA_ID_INVALID ? second : first;
	return first != SPA_ID_INVALID;
}

static bool is_device(const struct node *n)
{
	return n->kind == KIND_DEVICE && n->ready && !is_own(n);
}

static bool chose(const struct app *a, const struct node *device)
{
	for (char **name = a->outputs; name && *name; name++)
		if (same(*name, device->name))
			return true;
	return false;
}

/** Links the app's filter to the devices it should play on. Returns true once sound can flow. */
static bool sync_wires(struct app *a)
{
	struct mix *m = a->mix;
	struct node *n, *fallback = NULL;
	struct wire *w, *next;
	uint32_t sink_out[2], filter_in[2], filter_out[2];
	const uint32_t filter_id = pw_filter_get_node_id(m->filter);

	if (m->sink_id == SPA_ID_INVALID || filter_id == SPA_ID_INVALID || !find_pair(m->sink_id, false, sink_out) ||
	    !find_pair(filter_id, true, filter_in) || !find_pair(filter_id, false, filter_out))
		return false;

	spa_list_for_each(w, &m->wires, link)
		w->wanted = false;
	for (int ch = 0; ch < 2; ch++)
		want_wire(m, sink_out[ch], filter_in[ch], SPA_ID_INVALID);

	bool any = false;
	spa_list_for_each(n, &nodes, link) {
		if (!is_device(n))
			continue;
		if (!fallback || same(n->name, default_device))
			fallback = n;
		any |= a->all_outputs || chose(a, n);
	}
	spa_list_for_each(n, &nodes, link) {
		uint32_t in[2];
		if (!is_device(n) || !(any ? a->all_outputs || chose(a, n) : n == fallback) || !find_pair(n->id, true, in))
			continue;
		for (int ch = 0; ch < 2; ch++)
			want_wire(m, filter_out[ch], in[ch], n->id);
	}

	// New devices are connected before old ones are dropped, so a switch has no silent gap.
	bool waiting = false, flowing = false;
	spa_list_for_each(w, &m->wires, link) {
		waiting |= w->wanted && !w->active && !w->failed;
		flowing |= w->active && !w->failed && w->device_id != SPA_ID_INVALID;
	}
	spa_list_for_each_safe(w, next, &m->wires, link)
		if (!w->wanted && (!waiting || w->failed))
			drop_wire(w);
	return flowing;
}

// ---------------------------------------------------------------------------
// Moving apps to and from their virtual sink
// ---------------------------------------------------------------------------

static void set_target(struct node *n, const char *value)
{
	pw_metadata_set_property(metadata, n->id, "target.object", value ? "Spa:Id" : NULL, value);
}

static void sync_streams(struct app *a, bool attach)
{
	struct node *n, *sink = a->mix ? find_node(a->mix->sink_id) : NULL;
	char serial[32];
	if (!metadata || !sink || !sink->serial)
		return;
	snprintf(serial, sizeof serial, "%" PRIu64, sink->serial);
	spa_list_for_each(n, &nodes, link) {
		if (!belongs(n, a))
			continue;
		if (attach && !n->moved) {
			// The session manager may have restored our own sink as the target already.
			replace(&n->old_target, same(n->target, serial) ? NULL : n->target);
			n->moved = true;
			if (!same(n->target, serial))
				set_target(n, serial);
		} else if (!attach && n->moved) {
			n->moved = false;
			// Someone who moved the app elsewhere in the meantime meant it.
			if (same(n->target, serial))
				set_target(n, n->old_target);
		}
	}
}

// ---------------------------------------------------------------------------
// Ducking and metering
// ---------------------------------------------------------------------------

static float level(struct mix *m, float *reduction)
{
	const unsigned blocks = atomic_load(&m->dsp.blocks);
	const int64_t now = now_ms();
	if (blocks != m->seen_blocks) {
		m->seen_blocks = blocks;
		m->seen_at = now;
	}
	const bool stale = now - m->seen_at > STALE_MS;
	if (reduction)
		*reduction = stale ? 0 : atomic_load(&m->dsp.reduction_db);
	return stale ? DSP_SILENCE_DB : atomic_load(&m->dsp.rms_db);
}

static bool is_mixed(const struct app *a)
{
	return a->mix && !a->mix->release_at;
}

static void set_ducking(bool next)
{
	struct app *a;
	if (ducking == next)
		return;
	ducking = next;
	spa_list_for_each(a, &apps, link)
		apply_settings(a);
	changed();
}

static void on_duck(void *data, uint64_t expirations)
{
	struct app *a;
	const int64_t now = now_ms();
	spa_list_for_each(a, &apps, link) {
		if (!a->priority || !is_mixed(a))
			continue;
		struct mix *m = a->mix;
		if (level(m, NULL) > SPEECH_DB) {
			if (!m->speech_since)
				m->speech_since = now;
			m->loud_at = now;
			if (ducking || now - m->speech_since > SPEECH_HOLD_MS) {
				last_speech = now;
				set_ducking(true);
			}
		} else if (now - m->loud_at > SPEECH_GAP_MS) {
			m->speech_since = 0;
		}
	}
	if (ducking && now - last_speech >= DUCK_RELEASE_MS)
		set_ducking(false);
}

static void on_meter(void *data, uint64_t expirations)
{
	struct app *a;
	const char *comma = "";
	printf("{\"type\":\"meters\",\"levels\":{");
	spa_list_for_each(a, &apps, link) {
		float reduction;
		if (!is_mixed(a))
			continue;
		const float rms = level(a->mix, &reduction);
		printf("%s\"%d\":[%.1f,%.1f]", comma, a->id, rms, reduction);
		comma = ",";
	}
	puts("}}");
	fflush(stdout);
}

/** Runs each loop only while it is needed, so an idle engine does no work. */
static void refresh_loops(void)
{
	static bool meter_on, duck_on;
	struct app *a;
	bool mixed = false, call = false, other = false;
	spa_list_for_each(a, &apps, link) {
		if (!is_mixed(a))
			continue;
		mixed = true;
		*(a->priority ? &call : &other) = true;
	}
	const bool want_meter = meters && mixed, want_duck = auto_duck && call && other;
	if (want_meter != meter_on)
		arm(meter_timer, want_meter ? METER_MS : 0, want_meter ? METER_MS : 0);
	if (want_duck != duck_on)
		arm(duck_timer, want_duck ? DUCK_MS : 0, want_duck ? DUCK_MS : 0);
	meter_on = want_meter;
	duck_on = want_duck;
	if (!want_duck)
		set_ducking(false);
}

// ---------------------------------------------------------------------------
// Keeping everything in step
// ---------------------------------------------------------------------------

static void emit_state(void)
{
	struct app *a;
	struct node *n;
	const char *comma = "";
	printf("{\"type\":\"state\",\"ducking\":%s,\"apps\":[", ducking ? "true" : "false");
	spa_list_for_each(a, &apps, link) {
		bool playing = false;
		const char *sep = "";
		printf("%s{\"id\":%d,\"name\":", comma, a->id);
		print_json(a->key);
		printf(",\"binary\":");
		print_json(a->binary);
		printf(",\"icon\":");
		print_json(a->icon);
		printf(",\"titles\":[");
		spa_list_for_each(n, &nodes, link) {
			if (!belongs(n, a))
				continue;
			playing |= n->running;
			if (n->title) {
				fputs(sep, stdout);
				print_json(n->title);
				sep = ",";
			}
		}
		printf("],\"playing\":%s,\"mixed\":%s,\"capturing\":%s,\"priority\":%s,\"playingOn\":[", playing ? "true" : "false",
		       is_mixed(a) ? "true" : "false", is_capturing(a) ? "true" : "false", a->priority ? "true" : "false");
		sep = "";
		if (is_mixed(a)) {
			struct wire *w;
			uint32_t last = SPA_ID_INVALID;
			spa_list_for_each(w, &a->mix->wires, link) {
				if (!w->active || w->failed || w->device_id == SPA_ID_INVALID || w->device_id == last)
					continue;
				last = w->device_id;
				if (!(n = find_node(last)))
					continue;
				fputs(sep, stdout);
				print_json(n->name);
				sep = ",";
			}
		}
		printf("]}");
		comma = ",";
	}
	printf("],\"devices\":[");
	comma = "";
	spa_list_for_each(n, &nodes, link) {
		if (!is_device(n))
			continue;
		printf("%s{\"name\":", comma);
		print_json(n->name);
		printf(",\"label\":");
		print_json(n->description ? n->description : n->name);
		printf(",\"default\":%s}", same(n->name, default_device) ? "true" : "false");
		comma = ",";
	}
	puts("]}");
	fflush(stdout);
}

static void free_app(struct app *a)
{
	spa_list_remove(&a->link);
	for (char **name = a->outputs; name && *name; name++)
		free(*name);
	free(a->outputs);
	free(a->key);
	free(a->binary);
	free(a->icon);
	free(a);
}

static struct app *ensure_app(const char *key)
{
	struct app *a = find_app(key);
	if (a)
		return a;
	a = calloc(1, sizeof *a);
	a->id = next_app_id++;
	a->key = strdup(key);
	a->gain = 1;
	spa_list_append(&apps, &a->link);
	return a;
}

static void on_sync(void *data, uint64_t expirations)
{
	struct app *a, *next;
	struct node *n;
	const int64_t now = now_ms();
	int64_t wake = 0;
	bool releasing = false;
	sync_armed = false;
	if (!started)
		return;

	spa_list_for_each(n, &nodes, link) {
		if (n->kind != KIND_PLAYBACK || !n->ready || n->hidden || !node_app(n))
			continue;
		a = ensure_app(node_app(n));
		const struct client *c = find_client(n->client_id);
		if (n->binary || (c && c->binary))
			replace(&a->binary, n->binary ? n->binary : c->binary);
		if (n->icon)
			replace(&a->icon, n->icon);
	}

	spa_list_for_each_safe(a, next, &apps, link) {
		if (is_mixed(a)) {
			if (sync_wires(a))
				sync_streams(a, true);
			continue;
		}
		if (a->mix) {
			sync_streams(a, false);
			if (now < a->mix->release_at) {
				releasing = true;
				wake = wake ? SPA_MIN(wake, a->mix->release_at) : a->mix->release_at;
				continue;
			}
			stop_mix(a);
		}
		bool alive = false;
		spa_list_for_each(n, &nodes, link)
			alive |= belongs(n, a);
		if (!alive)
			free_app(a);
	}

	if (quitting) {
		if (!releasing) {
			pw_main_loop_quit(main_loop);
			return;
		}
	} else {
		refresh_loops();
		emit_state();
	}
	if (wake && !sync_armed) {
		sync_armed = true;
		arm(sync_timer, SPA_MAX(1, (int)(wake - now)), 0);
	}
}

static void release(struct app *a)
{
	if (!is_mixed(a))
		return;
	a->mix->release_at = now_ms() + RELEASE_MS;
	sync_streams(a, false);
	changed();
}

static void quit(void)
{
	struct app *a;
	quitting = started = true;
	spa_list_for_each(a, &apps, link)
		release(a);
	changed();
}

// ---------------------------------------------------------------------------
// What PipeWire tells us
// ---------------------------------------------------------------------------

static const char *look(const struct spa_dict *props, const char *key)
{
	const char *value = props ? spa_dict_lookup(props, key) : NULL;
	return value && *value ? value : NULL;
}

static void on_node_info(void *data, const struct pw_node_info *info)
{
	struct node *n = data;
	if (info->change_mask & PW_NODE_CHANGE_MASK_STATE)
		n->running = info->state == PW_NODE_STATE_RUNNING;
	if (info->change_mask & PW_NODE_CHANGE_MASK_PROPS) {
		const struct spa_dict *p = info->props;
		const char *role = look(p, PW_KEY_MEDIA_ROLE), *description = look(p, PW_KEY_NODE_DESCRIPTION);
		replace(&n->name, look(p, PW_KEY_NODE_NAME));
		replace(&n->description, description ? description : look(p, PW_KEY_NODE_NICK));
		replace(&n->app, look(p, PW_KEY_APP_NAME));
		replace(&n->binary, look(p, PW_KEY_APP_PROCESS_BINARY));
		replace(&n->pid, look(p, PW_KEY_APP_PROCESS_ID));
		replace(&n->icon, look(p, PW_KEY_APP_ICON_NAME));
		replace(&n->title, look(p, PW_KEY_MEDIA_NAME));
		// Alert sounds, the idle screen reader, and level meters that record an output.
		n->hidden = same(role, "event") || same(role, "Notification") || same(n->app, "speech-dispatcher-dummy") ||
			    spa_atob(look(p, PW_KEY_STREAM_MONITOR)) || spa_atob(look(p, PW_KEY_STREAM_CAPTURE_SINK)) || is_own(n);
	}
	n->ready = true;
	changed();
}

static const struct pw_node_events node_events = { PW_VERSION_NODE_EVENTS, .info = on_node_info };

static int on_metadata(void *data, uint32_t subject, const char *key, const char *type, const char *value)
{
	if (subject == PW_ID_CORE && (!key || same(key, "default.audio.sink"))) {
		char name[512] = "", field[64];
		if (value) {
			struct spa_json it[2];
			spa_json_init(&it[0], value, strlen(value));
			if (spa_json_enter_object(&it[0], &it[1]) > 0) {
				while (spa_json_get_string(&it[1], field, sizeof field) > 0) {
					const char *skipped;
					if (same(field, "name")) {
						if (spa_json_get_string(&it[1], name, sizeof name) <= 0)
							name[0] = 0;
					} else if (spa_json_next(&it[1], &skipped) <= 0) {
						break;
					}
				}
			}
		}
		replace(&default_device, name[0] ? name : NULL);
		changed();
	} else if (!key || same(key, "target.object")) {
		struct node *n = find_node(subject);
		if (n) {
			replace(&n->target, value);
			changed();
		}
	}
	return 0;
}

static const struct pw_metadata_events metadata_events = { PW_VERSION_METADATA_EVENTS, .property = on_metadata };

static uint32_t parse_id(const char *s)
{
	return s ? (uint32_t)strtoul(s, NULL, 10) : SPA_ID_INVALID;
}

static void on_global(void *data, uint32_t id, uint32_t permissions, const char *type, uint32_t version, const struct spa_dict *props)
{
	if (spa_streq(type, PW_TYPE_INTERFACE_Node)) {
		const char *class = look(props, PW_KEY_MEDIA_CLASS), *serial = look(props, PW_KEY_OBJECT_SERIAL);
		struct node *n = calloc(1, sizeof *n);
		n->id = id;
		n->client_id = parse_id(look(props, PW_KEY_CLIENT_ID));
		n->serial = serial ? strtoull(serial, NULL, 10) : 0;
		if (same(class, "Stream/Output/Audio"))
			n->kind = KIND_PLAYBACK;
		else if (same(class, "Stream/Input/Audio"))
			n->kind = KIND_CAPTURE;
		else if (same(class, "Audio/Sink") || same(class, "Audio/Duplex"))
			n->kind = KIND_DEVICE;
		spa_list_append(&nodes, &n->link);
		if (n->kind != KIND_OTHER) {
			n->proxy = pw_registry_bind(registry, id, type, PW_VERSION_NODE, 0);
			pw_proxy_add_object_listener(n->proxy, &n->listener, &node_events, n);
		}
	} else if (spa_streq(type, PW_TYPE_INTERFACE_Port)) {
		const char *channel = look(props, PW_KEY_AUDIO_CHANNEL);
		struct port *p = calloc(1, sizeof *p);
		p->id = id;
		p->node_id = parse_id(look(props, PW_KEY_NODE_ID));
		p->input = same(look(props, PW_KEY_PORT_DIRECTION), "in");
		snprintf(p->channel, sizeof p->channel, "%s", channel ? channel : "");
		spa_list_append(&ports, &p->link);
	} else if (spa_streq(type, PW_TYPE_INTERFACE_Client)) {
		struct client *c = calloc(1, sizeof *c);
		c->id = id;
		replace(&c->app, look(props, PW_KEY_APP_NAME));
		replace(&c->binary, look(props, PW_KEY_APP_PROCESS_BINARY));
		spa_list_append(&clients, &c->link);
	} else if (spa_streq(type, PW_TYPE_INTERFACE_Metadata) && !metadata && same(look(props, PW_KEY_METADATA_NAME), "default")) {
		metadata = pw_registry_bind(registry, id, type, PW_VERSION_METADATA, 0);
		metadata_id = id;
		pw_metadata_add_listener(metadata, &metadata_listener, &metadata_events, NULL);
	} else {
		return;
	}
	changed();
}

static void on_global_remove(void *data, uint32_t id)
{
	struct node *n = find_node(id);
	struct client *c = find_client(id);
	struct port *p, *next;
	struct app *a;
	if (n) {
		spa_list_remove(&n->link);
		if (n->proxy) {
			spa_hook_remove(&n->listener);
			pw_proxy_destroy(n->proxy);
		}
		char *const strings[] = { n->name, n->description, n->app, n->binary, n->pid, n->icon, n->title, n->target, n->old_target };
		for (size_t i = 0; i < SPA_N_ELEMENTS(strings); i++)
			free(strings[i]);
		free(n);
	} else if (c) {
		spa_list_remove(&c->link);
		free(c->app);
		free(c->binary);
		free(c);
	} else if (id == metadata_id) { // the session manager restarted
		spa_hook_remove(&metadata_listener);
		pw_proxy_destroy((struct pw_proxy *)metadata);
		metadata = NULL;
		metadata_id = SPA_ID_INVALID;
		spa_list_for_each(n, &nodes, link) {
			n->moved = false;
			replace(&n->target, NULL);
		}
	} else {
		spa_list_for_each_safe(p, next, &ports, link) {
			if (p->id != id)
				continue;
			// Ids are reused, so a link must not outlive its ports.
			spa_list_for_each(a, &apps, link) {
				struct wire *w, *after;
				if (a->mix)
					spa_list_for_each_safe(w, after, &a->mix->wires, link)
						if (w->in == id || w->out == id)
							drop_wire(w);
			}
			spa_list_remove(&p->link);
			free(p);
		}
	}
	changed();
}

static const struct pw_registry_events registry_events = {
	PW_VERSION_REGISTRY_EVENTS,
	.global = on_global,
	.global_remove = on_global_remove,
};

static void on_core_done(void *data, uint32_t id, int seq)
{
	if (id != PW_ID_CORE || seq != start_seq || started)
		return;
	// The first round trip lists the objects, the second brings their details.
	static bool listed;
	if (!listed) {
		listed = true;
		start_seq = pw_core_sync(core, PW_ID_CORE, 0);
		return;
	}
	started = true;
	changed();
}

static void on_core_error(void *data, uint32_t id, int seq, int res, const char *message)
{
	if (id == PW_ID_CORE && res == -EPIPE) {
		emit_error(NULL, "Lost the connection to PipeWire.");
		exit_code = 2;
		pw_main_loop_quit(main_loop);
	} else {
		fprintf(stderr, "pipewire: object %u: %s (%s)\n", id, message, spa_strerror(res));
	}
}

static const struct pw_core_events core_events = {
	PW_VERSION_CORE_EVENTS,
	.done = on_core_done,
	.error = on_core_error,
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

static void set_outputs(struct app *a, char *rest)
{
	for (char **name = a->outputs; name && *name; name++)
		free(*name);
	free(a->outputs);
	a->outputs = NULL;
	a->all_outputs = same(rest, "*");
	if (a->all_outputs || !rest || !*rest)
		return;
	int count = 0;
	char *field;
	while ((field = strsep(&rest, "\t"))) {
		a->outputs = realloc(a->outputs, (count + 2) * sizeof *a->outputs);
		a->outputs[count++] = strdup(field);
		a->outputs[count] = NULL;
	}
}

/**
 * meters 0|1              ducking 0|1
 * mix ID                  release ID
 * gain ID 0..3            mute ID 0|1        night ID 0|1        eq ID flat|voice|bass
 * priority ID 0|1         outputs ID [* | DEVICE...]             no device means the system default
 */
static void handle_command(char *line)
{
	const char *verb = strsep(&line, "\t"), *first = line ? line : "";
	if (same(verb, "meters")) {
		meters = atoi(first);
	} else if (same(verb, "ducking")) {
		auto_duck = atoi(first);
	} else {
		const char *id = strsep(&line, "\t");
		struct app *a, *found = NULL;
		spa_list_for_each(a, &apps, link)
			if (id && a->id == atoi(id))
				found = a;
		if (!(a = found))
			return; // it closed while the command was on its way
		if (same(verb, "mix"))
			start_mix(a);
		else if (same(verb, "release"))
			release(a);
		else if (same(verb, "outputs"))
			set_outputs(a, line);
		else if (!line)
			return;
		else if (same(verb, "gain")) {
			const double gain = strtod(line, NULL);
			if (isfinite(gain))
				a->gain = SPA_CLAMPF(gain, 0, DSP_GAIN_MAX);
		} else if (same(verb, "mute"))
			a->muted = atoi(line);
		else if (same(verb, "night"))
			a->night = atoi(line);
		else if (same(verb, "priority"))
			a->priority = atoi(line);
		else if (same(verb, "eq")) {
			for (int i = 0; i < DSP_EQ_COUNT; i++)
				if (same(line, dsp_eq_names[i]))
					a->eq = i;
		}
		apply_settings(a);
		if (same(verb, "gain") || same(verb, "mute") || same(verb, "night") || same(verb, "eq"))
			return; // nothing to link or report
	}
	changed();
}

static void on_stdin(void *data, int fd, uint32_t mask)
{
	static char buffer[16384];
	static size_t used;
	if (quitting)
		return;
	const ssize_t got = read(fd, buffer + used, sizeof buffer - 1 - used);
	if (got < 0 && (errno == EINTR || errno == EAGAIN))
		return;
	if (got <= 0) {
		pw_loop_update_io(loop, data ? *(struct spa_source **)data : NULL, 0);
		quit();
		return;
	}
	used += got;
	char *start = buffer, *end;
	while ((end = memchr(start, '\n', buffer + used - start))) {
		*end = 0;
		handle_command(start);
		start = end + 1;
	}
	used -= start - buffer;
	memmove(buffer, start, used);
	if (used == sizeof buffer - 1)
		used = 0; // no command is this long
}

static void on_signal(void *data, int signal)
{
	quit();
}

int main(int argc, char *argv[])
{
	static struct spa_source *input;
	setlocale(LC_NUMERIC, "C");
	signal(SIGPIPE, SIG_IGN);
	pw_init(&argc, &argv);
	spa_list_init(&clients);
	spa_list_init(&nodes);
	spa_list_init(&ports);
	spa_list_init(&apps);

	main_loop = pw_main_loop_new(NULL);
	loop = pw_main_loop_get_loop(main_loop);
	pw_loop_add_signal(loop, SIGINT, on_signal, NULL);
	pw_loop_add_signal(loop, SIGTERM, on_signal, NULL);
	sync_timer = pw_loop_add_timer(loop, on_sync, NULL);
	meter_timer = pw_loop_add_timer(loop, on_meter, NULL);
	duck_timer = pw_loop_add_timer(loop, on_duck, NULL);

	struct pw_context *context = pw_context_new(loop, NULL, 0);
	core = context ? pw_context_connect(context, pw_properties_new(PW_KEY_APP_NAME, "Tab Audio Mixer", NULL), 0) : NULL;
	if (!core) {
		emit_error(NULL, "Could not connect to PipeWire.");
		return 2;
	}
	pw_core_add_listener(core, &core_listener, &core_events, NULL);
	registry = pw_core_get_registry(core, PW_VERSION_REGISTRY, 0);
	pw_registry_add_listener(registry, &registry_listener, &registry_events, NULL);
	start_seq = pw_core_sync(core, PW_ID_CORE, 0);
	input = pw_loop_add_io(loop, STDIN_FILENO, SPA_IO_IN | SPA_IO_HUP, false, on_stdin, &input);

	pw_main_loop_run(main_loop);
	// Disconnecting removes everything this process created.
	pw_core_disconnect(core);
	pw_context_destroy(context);
	pw_main_loop_destroy(main_loop);
	pw_deinit();
	return exit_code;
}
