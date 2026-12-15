#include "Lite.h"
#include <stdbool.h>

// By-value ABI of TfLiteXNNPackDelegateOptionsDefault. Match the pinned
// TensorFlow Lite headers exactly, including their alignment and padding.
// https://github.com/tensorflow/tensorflow/blob/v2.22.0/tensorflow/lite/delegates/xnnpack/xnnpack_delegate.h
// https://github.com/tensorflow/tensorflow/blob/v2.11.0/tensorflow/lite/delegates/xnnpack/xnnpack_delegate.h
typedef struct {
    int32_t num_threads;
#if defined(__linux__)
    uint32_t runtime_flags;
#endif
    uint32_t flags;
    void *weights_cache;
#if defined(__linux__)
    bool handle_variable_ops;
    const char *weight_cache_file_path;
    int weight_cache_file_descriptor;
    void *weight_cache_provider;
    bool weight_cache_lock_memory;
#endif
} GSMXNNOptions;

const char *TfLiteVersion(void);
GSMXNNOptions TfLiteXNNPackDelegateOptionsDefault(void);

#if defined(__linux__)
const char *gsm_screenai_load_library(const char *path);
#endif
