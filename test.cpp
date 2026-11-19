
#include <iostream>
#include <vector>
#include <algorithm>
#include <iterator>

template <typename RandomAccessIterator, typename Order>
void quicksort(RandomAccessIterator first, RandomAccessIterator last, Order order) {
    if (last - first > 1) {
        RandomAccessIterator split = std::partition(first + 1, last, std::bind2nd(order, *first));
        std::iter_swap(first, split - 1);
        quicksort(first, split - 1, order);
        quicksort(split, last, order);
    }
}

template <typename RandomAccessIterator>
void quicksort(RandomAccessIterator first, RandomAccessIterator last) {
    quicksort(first, last, std::less<typename std::iterator_traits<RandomAccessIterator>::value_type>());
}

int main() {
    std::vector<int> arr = {35, 12, 8, 99, 21, 5};
    quicksort(arr.begin(), arr.end());
    for (int x : arr) std::cout << x << " ";
    std::cout << std::endl;
    std::cout << "3rd (index 2): " << arr[2] << ", 5th (index 4): " << arr[4] << std::endl;
    std::cout << "Sum: " << arr[2] + arr[4] << std::endl;
    return 0;
}
