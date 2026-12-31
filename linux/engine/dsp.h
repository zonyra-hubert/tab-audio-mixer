// The audio chain for one app: high-pass > EQ band > compressor > volume > ducking > meter.
// No PipeWire in here, so it can be tested on its own. Same curves as src/shared/dsp-presets.ts.
#pragma once
#include <stdatomic.h>
#include <stdbool.h>

#define DSP_GAIN_MAX 3.0f
#define DSP_SILENCE_DB -100.0f
#define DSP_DUCKED_GAIN 0.25f

enum dsp_eq { DSP_EQ_FLAT, DSP_EQ_VOICE, DSP_EQ_BASS, DSP_EQ_COUNT };
extern const char *const dsp_eq_names[DSP_EQ_COUNT];

struct dsp_biquad {
	double b0, b1, b2, a1, a2;
	double z1[2], z2[2];
};

struct dsp {
	// Written by the main thread, read by the audio thread.
	_Atomic float gain;
	_Atomic int eq;
	atomic_bool muted, night, ducked;
	// Written by the audio thread, read by the main thread.
	_Atomic float rms_db, reduction_db;
	_Atomic unsigned blocks;

	// Audio thread only.
	float rate;
	double volume, duck, night_mix, reduction;
	double highpass_hz, band_hz, band_db;
	bool band_shelf;
	int until_update;
	struct dsp_biquad highpass, band;
	double power;
	int power_count;
};

void dsp_init(struct dsp *d, float rate, bool ducked);
/** Audio thread only. Does nothing if the rate is the same. */
void dsp_set_rate(struct dsp *d, float rate);
/** Safe to call with in == out. */
void dsp_process(struct dsp *d, const float *const in[2], float *const out[2], int frames);
