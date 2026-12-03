#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <dlfcn.h>
#include <fcntl.h>
#include <sys/time.h>
#include <unistd.h>

namespace {
    timespec adjusted(clockid_t id, timespec value) {
        const auto* path = std::getenv("CORECI_TEST_CLOCK_FILE");
        if (path) {
            const int file = open(path, O_RDONLY);
            if (file >= 0) {
                char input[64]{};
                if (read(file, input, sizeof(input) - 1) > 0) {
                    long long realtime = 0, monotonic = 0;
                    if (std::sscanf(input, "freeze %lld %lld", &realtime, &monotonic) == 2) {
                        const auto ns = id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE ? realtime : monotonic;
                        value.tv_sec = ns / 1000000000;
                        value.tv_nsec = ns % 1000000000;
                    } else {
                        value.tv_sec += std::strtoll(input, nullptr, 10);
                    }
                }
                close(file);
            }
        }
        return value;
    }
} // namespace

extern "C" int clock_gettime(clockid_t id, timespec* value) noexcept {
    static const auto original = reinterpret_cast<int (*)(clockid_t, timespec*)>(dlsym(RTLD_NEXT, "clock_gettime"));
    const int result = original(id, value);
    const int saved = errno;
    if (result == 0 && (id == CLOCK_REALTIME || id == CLOCK_MONOTONIC || id == CLOCK_REALTIME_COARSE || id == CLOCK_MONOTONIC_COARSE)) {
        *value = adjusted(id, *value);
    }
    errno = saved;
    return result;
}

extern "C" int gettimeofday(timeval* value, void*) noexcept {
    timespec now{};
    const int result = clock_gettime(CLOCK_REALTIME, &now);
    if (result == 0) {
        value->tv_sec = now.tv_sec;
        value->tv_usec = static_cast<decltype(value->tv_usec)>(now.tv_nsec / 1000);
    }
    return result;
}

extern "C" time_t time(time_t* destination) noexcept {
    timespec now{};
    time_t result = -1;
    if (clock_gettime(CLOCK_REALTIME, &now) == 0) {
        result = now.tv_sec;
        if (destination) {
            *destination = result;
        }
    }
    return result;
}
