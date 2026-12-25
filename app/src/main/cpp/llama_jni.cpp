#include <jni.h>

#include "llama.h"

#include <algorithm>
#include <cstdint>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace {

struct ModelHandle {
    llama_model * model = nullptr;
};

void throw_java(JNIEnv * env, const char * message) {
    jclass exception = env->FindClass("java/lang/IllegalStateException");
    if (exception != nullptr) {
        env->ThrowNew(exception, message);
    }
}

bool process_tokens(
        llama_context * context,
        llama_batch_ext * batch,
        const std::vector<llama_token> & tokens,
        int32_t start,
        int32_t count,
        bool output_last) {
    llama_batch_ext_clear(batch);
    for (int32_t i = 0; i < count; ++i) {
        const int32_t batch_index = llama_batch_ext_add_token(batch, 0, tokens[start + i]);
        if (batch_index < 0) {
            return false;
        }
        const llama_pos position = start + i;
        if (!llama_batch_ext_set_pos(batch, batch_index, &position) ||
            !llama_batch_ext_set_output_logits(batch, batch_index, output_last && i == count - 1)) {
            return false;
        }
    }
    return llama_process(context, LLAMA_PROCESS_TYPE_DECODE, batch) == 0;
}

} // namespace

extern "C" JNIEXPORT jlong JNICALL
Java_dev_localagent_NativeLlama_loadModel(JNIEnv * env, jobject, jstring model_path) {
    const char * path = env->GetStringUTFChars(model_path, nullptr);
    if (path == nullptr) {
        throw_java(env, "Could not read the GGUF model path.");
        return 0;
    }

    llama_backend_init();
    llama_model_params params = llama_model_default_params();
    params.n_gpu_layers = 0;
    llama_model * model = llama_model_load_from_file(path, params);
    env->ReleaseStringUTFChars(model_path, path);
    if (model == nullptr) {
        throw_java(env, "llama.cpp could not load this GGUF model.");
        return 0;
    }

    auto handle = std::make_unique<ModelHandle>();
    handle->model = model;
    return reinterpret_cast<jlong>(handle.release());
}

extern "C" JNIEXPORT jstring JNICALL
Java_dev_localagent_NativeLlama_generate(
        JNIEnv * env,
        jobject,
        jlong native_handle,
        jstring jprompt,
        jint max_tokens) {
    auto * handle = reinterpret_cast<ModelHandle *>(native_handle);
    if (handle == nullptr || handle->model == nullptr) {
        throw_java(env, "Load a GGUF model before generating a response.");
        return nullptr;
    }

    const char * prompt_chars = env->GetStringUTFChars(jprompt, nullptr);
    if (prompt_chars == nullptr) {
        throw_java(env, "Could not read the prompt.");
        return nullptr;
    }
    const std::string prompt(prompt_chars);
    env->ReleaseStringUTFChars(jprompt, prompt_chars);

    const llama_vocab * vocab = llama_model_get_vocab(handle->model);
    std::vector<llama_token> tokens(prompt.size() + 2);
    int32_t token_count = llama_tokenize(
        vocab,
        prompt.data(),
        static_cast<int32_t>(prompt.size()),
        tokens.data(),
        static_cast<int32_t>(tokens.size()),
        true,
        true);
    if (token_count < 0) {
        tokens.resize(static_cast<size_t>(-token_count));
        token_count = llama_tokenize(
            vocab,
            prompt.data(),
            static_cast<int32_t>(prompt.size()),
            tokens.data(),
            static_cast<int32_t>(tokens.size()),
            true,
            true);
    }
    if (token_count <= 0) {
        throw_java(env, "Could not tokenize the prompt.");
        return nullptr;
    }
    tokens.resize(static_cast<size_t>(token_count));

    const int32_t generation_limit = std::clamp(static_cast<int32_t>(max_tokens), 1, 1024);
    constexpr uint32_t context_limit = 4096;
    if (tokens.size() + static_cast<size_t>(generation_limit) > context_limit) {
        throw_java(env, "Prompt is too large for the 4096-token on-device context.");
        return nullptr;
    }

    llama_context_params context_params = llama_context_default_params();
    context_params.n_ctx = context_limit;
    context_params.n_batch = 256;
    context_params.n_ubatch = 256;
    const auto cores = std::thread::hardware_concurrency();
    context_params.n_threads = static_cast<int32_t>(std::clamp(cores, 2u, 4u));
    context_params.n_threads_batch = context_params.n_threads;

    std::unique_ptr<llama_context, decltype(&llama_free)> context(
        llama_init_from_model(handle->model, context_params), llama_free);
    if (!context) {
        throw_java(env, "Could not allocate an inference context; the model may be too large for this device.");
        return nullptr;
    }

    std::unique_ptr<llama_batch_ext, decltype(&llama_batch_ext_free)> batch(
        llama_batch_ext_init(context.get()), llama_batch_ext_free);
    if (!batch) {
        throw_java(env, "Could not allocate an inference batch.");
        return nullptr;
    }

    constexpr int32_t batch_limit = 256;
    for (int32_t offset = 0; offset < token_count; offset += batch_limit) {
        const int32_t count = std::min(batch_limit, token_count - offset);
        const bool output_last = offset + count == token_count;
        if (!process_tokens(context.get(), batch.get(), tokens, offset, count, output_last)) {
            throw_java(env, "llama.cpp failed while evaluating the prompt.");
            return nullptr;
        }
    }

    std::unique_ptr<llama_sampler, decltype(&llama_sampler_free)> sampler(
        llama_sampler_chain_init(llama_sampler_chain_default_params()), llama_sampler_free);
    if (!sampler) {
        throw_java(env, "Could not initialize the token sampler.");
        return nullptr;
    }
    llama_sampler_chain_add(sampler.get(), llama_sampler_init_temp(0.7f));
    llama_sampler_chain_add(sampler.get(), llama_sampler_init_dist(LLAMA_DEFAULT_SEED));

    std::string output;
    for (int32_t i = 0; i < generation_limit; ++i) {
        const llama_token token = llama_sampler_sample(sampler.get(), context.get(), -1);
        if (llama_vocab_is_eog(vocab, token)) {
            break;
        }
        llama_sampler_accept(sampler.get(), token);

        std::vector<char> piece(256);
        int32_t piece_size = llama_token_to_piece(vocab, token, piece.data(), piece.size(), 0, true);
        if (piece_size < 0) {
            piece.resize(static_cast<size_t>(-piece_size));
            piece_size = llama_token_to_piece(vocab, token, piece.data(), piece.size(), 0, true);
        }
        if (piece_size > 0) {
            output.append(piece.data(), static_cast<size_t>(piece_size));
        }

        const llama_pos position = static_cast<llama_pos>(token_count + i);
        llama_batch_ext_clear(batch.get());
        const int32_t batch_index = llama_batch_ext_add_token(batch.get(), 0, token);
        if (batch_index < 0 ||
            !llama_batch_ext_set_pos(batch.get(), batch_index, &position) ||
            !llama_batch_ext_set_output_logits(batch.get(), batch_index, true) ||
            llama_process(context.get(), LLAMA_PROCESS_TYPE_DECODE, batch.get()) != 0) {
            throw_java(env, "llama.cpp failed while generating a response.");
            return nullptr;
        }
    }

    return env->NewStringUTF(output.c_str());
}

extern "C" JNIEXPORT void JNICALL
Java_dev_localagent_NativeLlama_closeModel(JNIEnv *, jobject, jlong native_handle) {
    auto * handle = reinterpret_cast<ModelHandle *>(native_handle);
    if (handle != nullptr) {
        llama_model_free(handle->model);
        delete handle;
    }
}
