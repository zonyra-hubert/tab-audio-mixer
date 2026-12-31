#include "dsp.h"
#include <math.h>
#include <string.h>

#define METER_FRAMES 256
#define UPDATE_FRAMES 16 // how often moving filters get new coefficients
#define BAND_Q 1.2

#define SMOOTHING 0.015
#define DUCK_DOWN (0.150 / 3)
#define DUCK_UP (0.500 / 3)

#define THRESHOLD -24.0
#define KNEE 12.0
#define RATIO 8.0
#define ATTACK 0.003
#define RELEASE 0.250

const char *const dsp_eq_names[DSP_EQ_COUNT] = { "flat", "voice", "bass" };

static const struct curve {
	double highpass_hz; // 10 Hz is below anything audible, so it acts as "off"
	bool shelf;
	double hz, db;
} curves[DSP_EQ_COUNT] = {
	[DSP_EQ_FLAT] = { 10, false, 3000, 0 },
	[DSP_EQ_VOICE] = { 100, false, 3000, 4.5 },
	[DSP_EQ_BASS] = { 10, true, 80, 5 },
};

/** Change in level, in dB (<= 0), for a peak at this level. */
static double compress(double db)
{
	const double slope = 1 / RATIO - 1, over = db - THRESHOLD;
	if (over <= 0)
		return 0;
	if (over < KNEE)
		return slope * over * over / (2 * KNEE);
	return slope * (over - KNEE / 2);
}

static void set_biquad(struct dsp_biquad *f, double b0, double b1, double b2, double a0, double a1, double a2)
{
	f->b0 = b0 / a0;
	f->b1 = b1 / a0;
	f->b2 = b2 / a0;
	f->a1 = a1 / a0;
	f->a2 = a2 / a0;
}

static void set_highpass(struct dsp_biquad *f, double hz, double rate)
{
	const double w = 2 * M_PI * hz / rate, c = cos(w), alpha = sin(w) / M_SQRT2; // Butterworth
	set_biquad(f, (1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + alpha, -2 * c, 1 - alpha);
}

static void set_band(struct dsp_biquad *f, bool shelf, double hz, double db, double rate)
{
	const double w = 2 * M_PI * hz / rate, c = cos(w), A = pow(10, db / 40);
	if (shelf) {
		const double k = 2 * sqrt(A) * sin(w) / M_SQRT2;
		set_biquad(f, A * ((A + 1) - (A - 1) * c + k), 2 * A * ((A - 1) - (A + 1) * c),
			   A * ((A + 1) - (A - 1) * c - k), (A + 1) + (A - 1) * c + k,
			   -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - k);
	} else {
		const double alpha = sin(w) / (2 * BAND_Q);
		set_biquad(f, 1 + alpha * A, -2 * c, 1 - alpha * A, 1 + alpha / A, -2 * c, 1 - alpha / A);
	}
}

static double run_biquad(struct dsp_biquad *f, int ch, double x)
{
	const double y = f->b0 * x + f->z1[ch];
	f->z1[ch] = f->b1 * x - f->a1 * y + f->z2[ch];
	f->z2[ch] = f->b2 * x - f->a2 * y;
	return y;
}

/** The tiny offset stops the filters sinking into denormals, which are very slow, on silence. */
static double clean(float x)
{
	return (isfinite(x) ? x : 0) + 1e-18;
}

static double step(double seconds, double rate)
{
	return 1 - exp(-1 / (seconds * rate));
}

void dsp_init(struct dsp *d, float rate, bool ducked)
{
	memset(d, 0, sizeof *d);
	d->rate = rate;
	atomic_store(&d->gain, 1);
	atomic_store(&d->ducked, ducked);
	atomic_store(&d->rms_db, DSP_SILENCE_DB);
	d->volume = 1;
	d->duck = ducked ? DSP_DUCKED_GAIN : 1;
	d->highpass_hz = curves[DSP_EQ_FLAT].highpass_hz;
	d->band_hz = curves[DSP_EQ_FLAT].hz;
	set_highpass(&d->highpass, d->highpass_hz, rate);
	set_band(&d->band, false, d->band_hz, 0, rate);
}

void dsp_set_rate(struct dsp *d, float rate)
{
	if (rate == d->rate)
		return;
	d->rate = rate;
	set_highpass(&d->highpass, d->highpass_hz, rate);
	set_band(&d->band, d->band_shelf, d->band_hz, d->band_db, rate);
}

/** Moves the filters towards the chosen preset. */
static void update_filters(struct dsp *d, const struct curve *want)
{
	const double k = 1 - exp(-UPDATE_FRAMES / (SMOOTHING * d->rate));
	if (fabs(want->highpass_hz - d->highpass_hz) > 0.01) {
		d->highpass_hz += (want->highpass_hz - d->highpass_hz) * k;
		set_highpass(&d->highpass, d->highpass_hz, d->rate);
	}
	// Changing a filter's type or frequency while it is boosting clicks. At 0 dB every band is a
	// pass-through, so go there first.
	const bool same = want->shelf == d->band_shelf && want->hz == d->band_hz;
	const double db = same ? want->db : 0;
	if (fabs(db - d->band_db) > 0.001) {
		d->band_db += (db - d->band_db) * k;
		if (fabs(db - d->band_db) <= 0.001)
			d->band_db = db;
	} else if (same) {
		return;
	} else {
		d->band_db = 0;
		d->band_shelf = want->shelf;
		d->band_hz = want->hz;
	}
	set_band(&d->band, d->band_shelf, d->band_hz, d->band_db, d->rate);
}

void dsp_process(struct dsp *d, const float *const in[2], float *const out[2], int frames)
{
	const struct curve *curve = &curves[atomic_load_explicit(&d->eq, memory_order_relaxed)];
	const double volume = atomic_load(&d->muted) ? 0 : atomic_load(&d->gain);
	const double duck = atomic_load(&d->ducked) ? DSP_DUCKED_GAIN : 1;
	const double night = atomic_load(&d->night) ? 1 : 0;
	const double smooth = step(SMOOTHING, d->rate), attack = step(ATTACK, d->rate), release = step(RELEASE, d->rate);
	const double ducking = step(duck < d->duck ? DUCK_DOWN : DUCK_UP, d->rate);
	// Chrome's compressor gives back 60% of what it takes from a full-scale signal. Match it, so
	// night mode sounds the same in both versions.
	const double makeup = -0.6 * compress(0);

	for (int i = 0; i < frames; i++) {
		if (--d->until_update < 0) {
			d->until_update = UPDATE_FRAMES - 1;
			update_filters(d, curve);
		}
		double x[2];
		for (int ch = 0; ch < 2; ch++)
			x[ch] = run_biquad(&d->band, ch, run_biquad(&d->highpass, ch, clean(in[ch][i])));

		d->night_mix += (night - d->night_mix) * smooth;
		double gain = 1;
		if (d->night_mix > 1e-4) {
			const double peak = fmax(fabs(x[0]), fabs(x[1]));
			const double want = peak > 1e-5 ? compress(20 * log10(peak)) : 0;
			d->reduction += (want - d->reduction) * (want < d->reduction ? attack : release);
			gain = pow(10, d->night_mix * (d->reduction + makeup) / 20);
		} else {
			d->reduction = 0;
		}

		d->volume += (volume - d->volume) * smooth;
		d->duck += (duck - d->duck) * ducking;
		gain *= d->volume * d->duck;
		for (int ch = 0; ch < 2; ch++) {
			const double y = x[ch] * gain;
			out[ch][i] = (float)y;
			d->power += y * y / 2;
		}
		if (++d->power_count == METER_FRAMES) {
			const double db = 10 * log10(d->power / METER_FRAMES + 1e-12);
			atomic_store(&d->rms_db, (float)fmax(DSP_SILENCE_DB, db));
			atomic_store(&d->reduction_db, (float)(d->reduction * d->night_mix));
			atomic_fetch_add(&d->blocks, 1);
			d->power = 0;
			d->power_count = 0;
		}
	}
}
