cmake_minimum_required(VERSION 3.20)
project(GsmTextractor LANGUAGES CXX)

add_library(host STATIC host/host.cpp host/hookcode.cpp host/textthread.cpp text.cpp)
target_include_directories(host PUBLIC include host)
target_compile_features(host PUBLIC cxx_std_17)
target_compile_definitions(host PUBLIC UNICODE _UNICODE VERSION="GSM-1")
target_compile_options(host PUBLIC /FIcommon.h /utf-8 /Brepro)
target_link_libraries(host PUBLIC advapi32 user32)

add_executable(TextractorCLI host/CLI/main.cpp)
target_link_libraries(TextractorCLI PRIVATE host)
target_link_options(TextractorCLI PRIVATE /Brepro /INCREMENTAL:NO /DEBUG:NONE)

enable_testing()
add_executable(buffer_test buffer_test.cpp)
target_link_libraries(buffer_test PRIVATE host)
add_test(NAME sentence_buffer COMMAND buffer_test)
