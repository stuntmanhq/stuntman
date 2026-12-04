// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StuntmanExecutor
/// @notice Compatibility-mode simulator. Stuntman never deploys this contract.
/// It is placed at the practising account's address through an eth_call state
/// override, so the agent's call runs with the right msg.sender and tx.origin,
/// and the resulting balances are read back in the same call. Used only when the
/// upstream node supports neither eth_simulateV1 nor debug_traceCall.
contract StuntmanExecutor {
    /// @param target, value, data  the agent's transaction
    /// @param readTargets, readData  static calls made after it (balances, allowances)
    function run(
        address target,
        uint256 value,
        bytes calldata data,
        address[] calldata readTargets,
        bytes[] calldata readData
    )
        external
        returns (bool ok, bytes memory ret, uint256 gasUsed, uint256 ethAfter, bool[] memory readOk, bytes[] memory readOut)
    {
        uint256 start = gasleft();
        (ok, ret) = target.call{value: value}(data);
        gasUsed = start - gasleft();
        ethAfter = address(this).balance;

        readOk = new bool[](readTargets.length);
        readOut = new bytes[](readTargets.length);
        for (uint256 i = 0; i < readTargets.length; i++) {
            if (readTargets[i].code.length == 0) continue;
            (readOk[i], readOut[i]) = readTargets[i].staticcall(readData[i]);
        }
    }

    // The practising account may receive ETH and NFTs during the call.
    receive() external payable {}

    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return 0x150b7a02;
    }

    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return 0xf23a6e61;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return 0xbc197c81;
    }
}
