#include <algorithm>
#include <cstdlib>
#include <new>

std::size_t allocated, allocations;
void* operator new(std::size_t n) {
    auto* p = std::malloc(std::max<std::size_t>(n, 1));
    if (!p) {
        throw std::bad_alloc();
    }
    ++allocations;
    allocated += n;
    return p;
}
void operator delete(void* p) noexcept {
    std::free(p);
}
void operator delete(void* p, std::size_t) noexcept {
    std::free(p);
}
