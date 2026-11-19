
#include <iostream>
#include <vector>
#include <algorithm>

int main() {
    std::vector<int> arr = {35, 12, 8, 99, 21, 5};
    std::sort(arr.begin(), arr.end());
    // Sorted: 5, 8, 12, 21, 35, 99
    // Third integer: 12 (index 2)
    // Fifth integer: 35 (index 4)
    // Sum: 12 + 35 = 47
    std::cout << arr[2] + arr[4] << std::endl;
    return 0;
}
