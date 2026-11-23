#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Makes a Java stand-in for Native.kt, so the JNI layer can be tested in an
ordinary Java VM (no phone needed), and checks Native.kt against the Rust
functions in android/src/lib.rs: same names, same number of arguments.

    python3 android/tests/stand_in.py OUT_DIR
"""
import re
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
kotlin = (root / "kotlin/io/github/priyanshdas/inkleaf/engine/Native.kt").read_text()
rust = (root / "src/lib.rs").read_text()

TYPES = {"String": "String", "String?": "String", "ByteArray": "byte[]", "ByteArray?": "byte[]", "Long": "long", "Int": "int",
         "Double": "double", "Boolean": "boolean", "IntArray": "int[]", "IntArray?": "int[]", "DoubleArray": "double[]",
         "Output": "Output", "Output?": "Output", "Progress?": "Progress", "SendEvents?": "SendEvents",
         "Array<ByteArray>": "byte[][]", "Bitmap": "Object", "Unit": "void"}

functions = []
for m in re.finditer(r"@JvmStatic external fun (\w+)\((.*?)\)(?:: ([\w<>?]+))?", kotlin):
    name, params, ret = m.group(1), m.group(2), m.group(3) or "Unit"
    args = [p.strip() for p in params.split(",") if p.strip()]
    functions.append((name, [(a.split(":")[0].strip(), a.split(":")[1].strip()) for a in args], ret))

# every Kotlin function has its Rust side, with the same number of arguments
rust_fns = {}
for m in re.finditer(r"native!\(Java_io_github_priyanshdas_inkleaf_engine_Native_(\w+)\(\s*env((?:,[^)]*?)?)\)\s*->", rust, re.S):
    rust_fns[m.group(1)] = len([a for a in m.group(2).split(",") if a.strip()])
for m in re.finditer(r"(\w+)!\(Java_io_github_priyanshdas_inkleaf_engine_Native_(\w+),", rust):
    macro, name = m.group(1), m.group(2)
    rust_fns[name] = {"editor_json": 1, "page_json": 2, "mark_call": 3, "editor_set": 2, "editor_yes_no": 1}[macro]
problems = []
for name, args, _ in functions:
    if name not in rust_fns:
        problems.append(f"{name} has no Rust side")
    elif rust_fns[name] != len(args):
        problems.append(f"{name}: Kotlin has {len(args)} arguments, Rust {rust_fns[name]}")
for name in rust_fns:
    if name not in {f[0] for f in functions}:
        problems.append(f"{name} is in Rust but not in Native.kt")
if problems:
    sys.exit("\n".join(problems))

out = Path(sys.argv[1]) / "io/github/priyanshdas/inkleaf/engine"
out.mkdir(parents=True, exist_ok=True)
lines = ["// Made by android/tests/stand_in.py from Native.kt: don't edit.", "package io.github.priyanshdas.inkleaf.engine;", "",
         "public final class Native {", "    static { System.loadLibrary(\"inkleaf\"); }"]
for m in re.finditer(r"const val (\w+) = (-?\d+L?)", kotlin):
    kind = "long" if m.group(2).endswith("L") else "int"
    lines.append(f"    public static final {kind} {m.group(1)} = {m.group(2)};")
for name, args, ret in functions:
    if any(t == "Bitmap" for _, t in args):
        continue  # Android only
    params = ", ".join(f"{TYPES[t]} {n}" for n, t in args)
    lines.append(f"    public static native {TYPES[ret]} {name}({params});")
lines.append("}")
(out / "Native.java").write_text("\n".join(lines) + "\n")
(out / "EngineException.java").write_text(
    "package io.github.priyanshdas.inkleaf.engine;\npublic class EngineException extends RuntimeException {\n"
    "    public final int code;\n    public EngineException(int code, String message) { super(message); this.code = code; }\n}\n")
(out / "Output.java").write_text(
    "package io.github.priyanshdas.inkleaf.engine;\npublic class Output {\n    public final byte[] bytes; public final String text; public final long number;\n"
    "    public Output(byte[] bytes, String text, long number) { this.bytes = bytes; this.text = text; this.number = number; }\n}\n")
(out / "Progress.java").write_text("package io.github.priyanshdas.inkleaf.engine;\npublic interface Progress { boolean report(int done, int total); }\n")
(out / "SendEvents.java").write_text(
    "package io.github.priyanshdas.inkleaf.engine;\npublic interface SendEvents { void event(String id, int state, int percent, String message); }\n")
print(f"{len(functions)} functions match; Java stand-in in {out}")
