#!/bin/sh
# Builds the engine, then a small C++ program that uses it only through
# inkleaf_engine.h, and runs it. Linux; needs PDFium (node tools/fetch-pdfium.mjs).
set -e
root="$(cd "$(dirname "$0")/../../.." && pwd)"
cd "$root"
cargo build --release -p inkleaf-engine
mkdir -p target/smoke
${CXX:-g++} -std=c++17 -O1 -Wall -Wextra -Werror -pthread \
  -I engine/include engine/tests/c/smoke.cpp \
  -L target/release -linkleaf_engine -Wl,-rpath,"$root/target/release" \
  -o target/smoke/smoke
target/smoke/smoke "${INKLEAF_PDFIUM:-third_party/pdfium/linux-x64/lib/libpdfium.so}" tests/fixtures
