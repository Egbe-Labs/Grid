// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MemeCurve} from "./MemeCurve.sol";

interface IGridPoolFactory {
    function registerMemeFor(address creator, bytes32 market, uint8 side) external returns (uint256 memeId);
    function setMemeCurve(uint256 memeId, address curve) external;
}

/// @title MemeFactory
/// @notice Launching is free and open to any eligible wallet, any number of times. One call registers the
///         meme in the pool (so stakes can be tagged and rewarded) and deploys its token and curve.
///         The creator owns the meme, not the factory. The token has no allocation for anyone.
contract MemeFactory is Ownable {
    IGridPoolFactory public immutable pool;
    IERC20 public immutable usdc;
    address public treasury;
    bool public paused; // stops new launches and new buys; sells and claims stay open

    mapping(uint256 => address) public curveOf;
    uint256 public launched;

    event MemeLaunched(
        uint256 indexed memeId, address indexed creator, address indexed curve,
        bytes32 market, uint8 side, string name, string symbol, string imageURI
    );
    event TreasuryChanged(address treasury);

    error Invalid();
    error LaunchesPaused();

    constructor(address owner_, IGridPoolFactory pool_, IERC20 usdc_, address treasury_) Ownable(owner_) {
        pool = pool_;
        usdc = usdc_;
        treasury = treasury_;
    }

    function setTreasury(address t) external onlyOwner {
        if (t == address(0)) revert Invalid();
        treasury = t;
        emit TreasuryChanged(t);
    }

    function setPaused(bool p) external onlyOwner { paused = p; }

    function launch(bytes32 market, uint8 side, string calldata name, string calldata symbol, string calldata imageURI)
        external returns (uint256 memeId, address curve)
    {
        if (paused) revert LaunchesPaused();
        if (bytes(name).length == 0 || bytes(name).length > 40) revert Invalid();
        if (bytes(symbol).length == 0 || bytes(symbol).length > 10) revert Invalid();
        if (bytes(imageURI).length > 200) revert Invalid();

        memeId = pool.registerMemeFor(msg.sender, market, side); // checks side and eligibility
        curve = address(new MemeCurve(name, symbol, imageURI, usdc, address(pool), address(this), msg.sender, memeId));
        pool.setMemeCurve(memeId, curve);
        curveOf[memeId] = curve;
        launched += 1;
        emit MemeLaunched(memeId, msg.sender, curve, market, side, name, symbol, imageURI);
    }
}
