// Private, single-client worker. No paths or transcripts in the request command line.
#include "voxcpm2_runtime.h"
#include "ggml-backend.h"
#include "nlohmann/json.hpp"
#include <algorithm>
#include <cmath>
#include <csignal>
#include <iostream>
#include <list>
#include <stdexcept>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) try {
    const auto parent = getppid();
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != parent || parent == 1) return 1;
    // Reserve the original stdout for the framed protocol, including during model load.
    FILE *out = fdopen(dup(STDOUT_FILENO), "wb");
    if (!out || dup2(STDERR_FILENO, STDOUT_FILENO) < 0) return 1;
    ggml_time_init();
    ggml_backend_load_all();
    bool gpu = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU) != nullptr;
    if (argc == 2 && std::string(argv[1]) == "--check") {
        fprintf(out, "%s\n", gpu ? "cuda" : "cpu");
        return 0;
    }
    if (argc != 5) return 2;
    int layers = std::stoi(argv[3]);
    if (layers > 0 && !gpu) throw std::runtime_error("CUDA unavailable");
    VoxCPM2Runtime runtime;
    if (!runtime.init(argv[1], argv[2], layers, layers > 0)) throw std::runtime_error(runtime.last_error());
    runtime.set_n_threads(std::stoi(argv[4]));
    fprintf(out, "ready %d\n", runtime.sample_rate());
    fflush(out);
    // AudioVAE features depend only on the exact mono PCM within this model instance.
    // Keep up to eight references in memory, never on disk or across model changes.
    struct Prompt { std::vector<int16_t> pcm; std::vector<float> features; };
    std::list<Prompt> prompts;
    std::string line;
    while (std::getline(std::cin, line)) {
        auto req = nlohmann::json::parse(line);
        auto text = req.at("text").get<std::string>();
        auto transcript = req.at("transcript").get<std::string>();
        auto count = req.at("frames").get<int>();
        if (text.empty() || transcript.empty() || count < 1 || count > 16000 * 60)
            throw std::runtime_error("Expected text, transcript and reference up to 60 seconds");
        std::vector<int16_t> raw(count);
        if (!std::cin.read(reinterpret_cast<char *>(raw.data()), count * sizeof(int16_t))) return 1;
        std::vector<float> ref(count);
        std::transform(raw.begin(), raw.end(), ref.begin(), [](int16_t x){ return x / 32768.f; });
        VoxCPM2GenerateParams params;
        params.reference_sample_rate = 16000;
        params.inference_timesteps = req.at("steps");
        params.cfg_value = req.at("cfg");
        params.seed = 42;
        auto it = std::find_if(prompts.begin(), prompts.end(), [&](const Prompt &p){ return p.pcm == raw; });
        const bool hit = it != prompts.end();
        if (hit) prompts.splice(prompts.begin(), prompts, it);
        else {
            if (prompts.size() == 8) prompts.pop_back();
            prompts.push_front({std::move(raw), {}});
        }
        auto audio = runtime.generate_with_continuation(text, transcript, ref, params, &prompts.front().features);
        if (audio.empty()) throw std::runtime_error(runtime.last_error());
        raw.resize(audio.size());
        std::transform(audio.begin(), audio.end(), raw.begin(), [](float x) -> int16_t {
            if (!std::isfinite(x)) throw std::runtime_error("Invalid generated audio");
            return std::lround(std::clamp(x, -1.f, 1.f) * 32767.f);
        });
        fprintf(out, "%zu %d\n", raw.size(), int(hit));
        if (fwrite(raw.data(), sizeof(int16_t), raw.size(), out) != raw.size() || fflush(out)) return 1;
    }
    return 0;
} catch (const std::exception &e) {
    std::cerr << "VoxCPM2: " << e.what() << std::endl;
    return 1;
}
