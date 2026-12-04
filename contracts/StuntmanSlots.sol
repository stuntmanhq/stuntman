// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StuntmanSlots
/// @notice Storage reader for contracts the agent deployed in practice. In a
/// later simulated block it replaces the contract's code (its storage stays),
/// takes 32-byte slot keys as calldata and returns their values in order.
/// Stuntman never deploys it.
contract StuntmanSlots {
    fallback() external {
        assembly {
            let n := div(calldatasize(), 32)
            for { let i := 0 } lt(i, n) { i := add(i, 1) } {
                mstore(mul(i, 32), sload(calldataload(mul(i, 32))))
            }
            return(0, mul(n, 32))
        }
    }
}
