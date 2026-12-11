# SPDX-License-Identifier: GPL-3.0-or-later
# InkLeaf PDF, the desktop app: Qt Widgets on top of the Rust engine.
#
#   cmake -S desktop -B build/desktop -G Ninja -DCMAKE_PREFIX_PATH=C:/Qt/6.12.1/msvc2022_64
#   cmake --build build/desktop
#
# The engine is built with cargo as part of the build (release, so pages
# draw quickly even in a debug build of the app), and pdfium is copied next
# to the program, where the engine looks for it.

cmake_minimum_required(VERSION 3.24)
project(InkLeafPDF VERSION 4.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Widgets Svg PrintSupport)
qt_standard_project_setup()

get_filename_component(REPO "${CMAKE_CURRENT_SOURCE_DIR}/.." ABSOLUTE)

# --- the engine ------------------------------------------------------------------------

if(WIN32)
    if(CMAKE_SYSTEM_PROCESSOR MATCHES "ARM64|aarch64")
        set(PDFIUM_PLATFORM win-arm64)
    else()
        set(PDFIUM_PLATFORM win-x64)
    endif()
    set(ENGINE_FILE inkleaf_engine.dll)
    set(ENGINE_LINK inkleaf_engine.dll.lib)
    set(PDFIUM_FILE bin/pdfium.dll)
else()
    if(CMAKE_SYSTEM_PROCESSOR MATCHES "aarch64|arm64")
        set(PDFIUM_PLATFORM linux-arm64)
    else()
        set(PDFIUM_PLATFORM linux-x64)
    endif()
    set(ENGINE_FILE libinkleaf_engine.so)
    set(ENGINE_LINK libinkleaf_engine.so)
    set(PDFIUM_FILE lib/libpdfium.so)
endif()

set(ENGINE_DIR "${REPO}/target/release")
set(PDFIUM_PATH "${REPO}/third_party/pdfium/${PDFIUM_PLATFORM}/${PDFIUM_FILE}")
if(NOT EXISTS "${PDFIUM_PATH}")
    message(FATAL_ERROR "PDFium isn't there yet. Run: node tools/fetch-pdfium.mjs")
endif()

# cargo decides for itself whether anything changed, so it runs every build
add_custom_target(engine
    COMMAND cargo build --release -p inkleaf-engine
    WORKING_DIRECTORY "${REPO}"
    BYPRODUCTS "${ENGINE_DIR}/${ENGINE_LINK}"
    COMMENT "Building the engine"
    USES_TERMINAL)

add_library(inkleaf_engine SHARED IMPORTED)
set_target_properties(inkleaf_engine PROPERTIES
    IMPORTED_LOCATION "${ENGINE_DIR}/${ENGINE_FILE}"
    INTERFACE_INCLUDE_DIRECTORIES "${REPO}/engine/include")
if(WIN32)
    set_target_properties(inkleaf_engine PROPERTIES IMPORTED_IMPLIB "${ENGINE_DIR}/${ENGINE_LINK}")
endif()
add_dependencies(inkleaf_engine engine)

# --- the app ---------------------------------------------------------------------------

qt_add_executable(inkleaf WIN32
    src/main.cpp
    src/engine.cpp src/engine.h
    src/renderer.cpp src/renderer.h
    src/theme.cpp src/theme.h
    src/commands.cpp src/commands.h
    src/titlebar.cpp src/titlebar.h
    src/toolbars.cpp src/toolbars.h
    src/ribbon.cpp src/ribbon.h
    src/pageview.cpp src/pageview.h
    src/thumbnails.cpp src/thumbnails.h
    src/welcome.cpp src/welcome.h
    src/findbar.cpp src/findbar.h
    src/printing.cpp src/printing.h
    src/marks.cpp src/marks.h
    src/editing.cpp
    src/styles.cpp src/styles.h
    src/inspector.cpp src/inspector.h
    src/mainwindow.cpp src/mainwindow.h
)

file(GLOB ICONS RELATIVE "${CMAKE_CURRENT_SOURCE_DIR}" assets/icons/*.svg)
qt_add_resources(inkleaf assets
    PREFIX /
    FILES
        ${ICONS}
        assets/fonts/InstrumentSans-latin-normal.ttf
        assets/fonts/InstrumentSans-latin-italic.ttf
        assets/fonts/InstrumentSans-latin-ext-normal.ttf
        assets/fonts/InstrumentSans-latin-ext-italic.ttf
        assets/inkleaf.png
)

if(WIN32)
    target_sources(inkleaf PRIVATE assets/inkleaf.rc)
endif()

set_target_properties(inkleaf PROPERTIES OUTPUT_NAME "InkLeaf PDF")
if(NOT WIN32)
    set_target_properties(inkleaf PROPERTIES OUTPUT_NAME inkleaf-pdf BUILD_RPATH "$ORIGIN")
endif()

target_link_libraries(inkleaf PRIVATE Qt6::Widgets Qt6::Svg Qt6::PrintSupport inkleaf_engine)
if(MSVC)
    target_compile_options(inkleaf PRIVATE /W4 /utf-8 /permissive-)
else()
    target_compile_options(inkleaf PRIVATE -Wall -Wextra)
endif()

# the engine and pdfium go next to the program
add_custom_command(TARGET inkleaf POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ENGINE_DIR}/${ENGINE_FILE}" "$<TARGET_FILE_DIR:inkleaf>"
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${PDFIUM_PATH}" "$<TARGET_FILE_DIR:inkleaf>")

# on Windows, Qt's own DLLs too, so the program starts with a double click
if(WIN32)
    find_program(WINDEPLOYQT windeployqt HINTS "${Qt6_DIR}/../../../bin" REQUIRED)
    add_custom_command(TARGET inkleaf POST_BUILD
        COMMAND "${WINDEPLOYQT}" --no-translations --no-compiler-runtime --no-opengl-sw --no-system-d3d-compiler
                --verbose 0 "$<TARGET_FILE:inkleaf>")
endif()
