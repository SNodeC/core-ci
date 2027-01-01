#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <ctime>
#include <fcntl.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

namespace {
    timespec adjusted(clockid_t id, timespec value) {
        const auto* path = std::getenv("CORECI_TEST_CLOCK_FILE");
        const bool wall = id == CLOCK_REALTIME || id == CLOCK_REALTIME_COARSE;
        if (path && (wall || !std::getenv("CORECI_TEST_WALL_ONLY"))) {
            const int file = open(path, O_RDONLY);
            if (file >= 0) {
                char input[64]{};
                if (read(file, input, sizeof(input) - 1) > 0) {
                    long long realtime = 0, monotonic = 0;
                    if (std::sscanf(input, "freeze %lld %lld", &realtime, &monotonic) == 2) {
                        const auto ns = wall ? realtime : monotonic;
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
    const int result = static_cast<int>(syscall(SYS_clock_gettime, id, value));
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
