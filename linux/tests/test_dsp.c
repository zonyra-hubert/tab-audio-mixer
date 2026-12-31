// Checks the audio chain with test tones. Run with `make test`.
#include "../engine/dsp.h"
#include <math.h>
#include <stdio.h>

#define RATE 48000
#define BLOCK 256

static int failures;

static void check(const char *what, double got, double want, double tolerance)
{
	const int ok = fabs(got - want) <= tolerance;
	printf("%s %s: %.2f (expected %.2f)\n", ok ? "ok  " : "FAIL", what, got, want);
	failures += !ok;
}

static double phase, last, jump;

/** Plays a tone through the chain and returns the change in level, in dB, over the second half. */
static double play(struct dsp *d, double hz, double amplitude, double seconds)
{
	const int blocks = (int)(seconds * RATE / BLOCK);
	double in_power = 0, out_power = 0;
	jump = 0;
	for (int b = 0; b < blocks; b++) {
		float l[BLOCK], r[BLOCK], ol[BLOCK], or[BLOCK];
		for (int i = 0; i < BLOCK; i++, phase += 2 * M_PI * hz / RATE)
			l[i] = r[i] = (float)(amplitude * sin(phase));
		dsp_process(d, (const float *[]){ l, r }, (float *[]){ ol, or }, BLOCK);
		for (int i = 0; i < BLOCK; i++) {
			jump = fmax(jump, fabs(ol[i] - last));
			last = ol[i];
			if (b >= blocks / 2) {
				in_power += l[i] * l[i];
				out_power += ol[i] * ol[i];
			}
		}
	}
	return 10 * log10((out_power + 1e-12) / (in_power + 1e-12));
}

static struct dsp fresh(void)
{
	struct dsp d;
	dsp_init(&d, RATE, false);
	last = phase = 0;
	return d;
}

int main(void)
{
	struct dsp d = fresh();
	check("flat 1 kHz", play(&d, 1000, 0.1, 1), 0, 0.05);
	check("flat 50 Hz", play(&d, 50, 0.1, 1), 0, 0.1);
	check("meter", atomic_load(&d.rms_db), 20 * log10(0.1 / M_SQRT2), 0.5);
	atomic_store(&d.gain, 3);
	check("volume 300%", play(&d, 1000, 0.1, 1), 9.54, 0.05);
	atomic_store(&d.muted, true);
	check("muted is silent", play(&d, 1000, 0.1, 1) < -80, 1, 0);

	d = fresh();
	atomic_store(&d.eq, DSP_EQ_VOICE);
	check("voice 3 kHz", play(&d, 3000, 0.1, 1), 4.5, 0.1);
	check("voice 100 Hz corner", play(&d, 100, 0.1, 1), -3.01, 0.1);
	atomic_store(&d.eq, DSP_EQ_BASS);
	check("bass 20 Hz", play(&d, 25, 0.1, 2), 5, 0.4);
	check("bass 3 kHz", play(&d, 3000, 0.1, 1), 0, 0.1);

	d = fresh();
	atomic_store(&d.night, true);
	const double quiet = play(&d, 1000, 0.01, 2), loud = play(&d, 1000, 1, 2);
	check("night mode lifts quiet sound", quiet, 9.45, 0.2);
	check("night mode lowers loud sound", loud, -5.5, 1.5);
	check("night mode reports reduction", atomic_load(&d.reduction_db), -15, 1.5);

	d = fresh();
	atomic_store(&d.ducked, true);
	check("ducked", play(&d, 1000, 0.1, 2), -12.04, 0.05);
	atomic_store(&d.ducked, false);
	check("unducked", play(&d, 1000, 0.1, 4), 0, 0.05);

	// A 100 Hz tone at 0.5 moves by at most 0.0065 a sample. A click would be far more.
	d = fresh();
	play(&d, 100, 0.5, 0.5);
	double worst = 0;
	for (int i = 0; i < 12; i++) {
		atomic_store(&d.eq, i % DSP_EQ_COUNT);
		atomic_store(&d.muted, i % 4 == 3);
		play(&d, 100, 0.5, 0.2);
		worst = fmax(worst, jump);
	}
	check("no clicks when switching", worst < 0.02, 1, 0);

	d = fresh();
	float bad[4] = { NAN, INFINITY, -INFINITY, NAN }, out[2][4];
	dsp_process(&d, (const float *[]){ bad, bad }, (float *[]){ out[0], out[1] }, 4);
	check("recovers from broken input", play(&d, 1000, 0.1, 1), 0, 0.05);

	printf(failures ? "%d failed\n" : "All passed\n", failures);
	return failures != 0;
}
