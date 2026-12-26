#![forbid(unsafe_code)]

/// Computes the ledger fee in cents (1% fee with a 1-cent minimum for positive amounts).
pub fn calc_fee(cents: i64) -> i64 {
    if cents <= 0 {
        0
    } else if cents < 100 {
        1
    } else {
        cents / 100
    }
}
