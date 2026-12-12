// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Automatic eligibility check (e.g. the US exclusion). No invites, no manual approval.
interface IEligibility {
    function isEligible(address account) external view returns (bool);
}
