
#include <iostream>
#include <vector>
#include <iterator>
#include <algorithm>
#include <functional>

template < typename RandomAccessIterator, typename Order >
void quicksort ( RandomAccessIterator first , RandomAccessIterator last , Order order )
{
    if ( last - first > 1 )
    {
        RandomAccessIterator split = std::partition ( first + 1 , last , std::bind2nd ( order , * first ));
        std::iter_swap ( first , split - 1 );
        quicksort ( first , split - 1 , order );
        quicksort ( split , last , order );
    }
}

template < typename RandomAccessIterator >
void quicksort ( RandomAccessIterator first , RandomAccessIterator last )
{
    quicksort ( first , last , std::less < typename std::iterator_traits < RandomAccessIterator >:: value_type > ());
}

int main() {
    std::vector<int> arr = {35, 12, 8, 99, 21, 5};
    quicksort(arr.begin(), arr.end());
    
    std::cout << "Sorted: ";
    for(int x : arr) std::cout << x << " ";
    std::cout << std::endl;
    
    // 0-indexed: 3rd integer is index 2, 5th integer is index 4
    int third = arr[2];
    int fifth = arr[4];
    std::cout << "Third: " << third << ", Fifth: " << fifth << std::endl;
    std::cout << "Sum: " << (third + fifth) << std::endl;
    return 0;
}
