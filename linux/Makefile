CFLAGS ?= -O2 -g
CFLAGS += -std=gnu11 -Wall -Wextra -Wno-unused-parameter
PW_CFLAGS = $(shell pkg-config --cflags libpipewire-0.3)
PW_LIBS = $(shell pkg-config --libs libpipewire-0.3)

all: build/tab-audio-mixer-engine

build/tab-audio-mixer-engine: engine/engine.c engine/dsp.c engine/dsp.h | build
	$(CC) $(CFLAGS) $(PW_CFLAGS) -o $@ engine/engine.c engine/dsp.c $(LDFLAGS) $(PW_LIBS) -lm

build/test_dsp: tests/test_dsp.c engine/dsp.c engine/dsp.h | build
	$(CC) $(CFLAGS) -o $@ tests/test_dsp.c engine/dsp.c -lm

build:
	mkdir -p $@

test: all build/test_dsp
	build/test_dsp
	python3 tests/test_engine.py
	python3 tests/test_window.py

run: all
	python3 -m tab_audio_mixer

deb: all
	./build-deb.sh

clean:
	rm -rf build

.PHONY: all test run deb clean
