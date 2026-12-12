# Builds agetor-dictation (main.cpp) with whisper.cpp inside the same build. Driven by scripts/build-dictation.ts, which sets
# WHISPER_SRC to the pinned whisper.cpp checkout and the cache options below. Not meant to be run by hand.
cmake_minimum_required(VERSION 3.20)
project(agetor_dictation CXX C)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT WHISPER_SRC)
  message(FATAL_ERROR "WHISPER_SRC must point at the whisper.cpp source tree")
endif()

add_subdirectory(${WHISPER_SRC} whisper EXCLUDE_FROM_ALL)

add_executable(agetor-dictation main.cpp)
target_include_directories(agetor-dictation PRIVATE ${WHISPER_SRC}/include ${WHISPER_SRC}/ggml/include)
target_compile_definitions(agetor-dictation PRIVATE NDEBUG)
target_link_libraries(agetor-dictation PRIVATE whisper)
# Drop code nothing reaches, and keep the binary free of build paths (-ffile-prefix-map is set by the build script).
target_link_options(agetor-dictation PRIVATE -Wl,-dead_strip)
