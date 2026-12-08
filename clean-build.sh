#!/usr/bin/env bash

rm -rf public/ resources/_gen/ .hugo_build.lock
#hugo server -D --disableFastRender --ignoreCache --gc
hugo server -D --disableFastRender