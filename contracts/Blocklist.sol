// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {IEligibility} from "./IEligibility.sol";

/// @notice Simple eligibility source: everyone is eligible unless blocked.
contract Blocklist is IEligibility, Ownable {
    mapping(address => bool) public blocked;

    constructor(address owner_) Ownable(owner_) {}

    function setBlocked(address account, bool value) external onlyOwner {
        blocked[account] = value;
    }

    function isEligible(address account) external view returns (bool) {
        return !blocked[account];
    }
}
