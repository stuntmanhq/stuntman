// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StuntmanDeployer
/// @notice Fallback for nodes whose eth_simulateV1 cannot run a contract
/// creation directly. Placed at the agent's address by state override (with
/// the agent's practice nonce), so CREATE lands at the same address a real
/// deployment would, with the agent as msg.sender. Takes init code as calldata
/// and returns the new address (32 bytes) followed by the deployed runtime code,
/// or bubbles up the constructor's revert. Some nodes ignore a nonce override
/// for CREATE, so Stuntman checks the returned address.
/// Stuntman never deploys it.
contract StuntmanDeployer {
    fallback() external payable {
        assembly {
            let size := calldatasize()
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, size)
            let addr := create(callvalue(), ptr, size)
            if iszero(addr) {
                returndatacopy(0, 0, returndatasize())
                revert(0, returndatasize())
            }
            let codeSize := extcodesize(addr)
            mstore(0, addr)
            extcodecopy(addr, 32, 0, codeSize)
            return(0, add(codeSize, 32))
        }
    }
}
