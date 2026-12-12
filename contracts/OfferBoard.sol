// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC1155} from "@openzeppelin/contracts/token/ERC1155/IERC1155.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEligibility} from "./IEligibility.sol";

interface IPoolForBoard is IERC1155 {
    function roundInfo(uint256 roundId)
        external view
        returns (uint8 state, uint64 lockTime, uint64 tradeStop, uint64 closeTime, uint64 resultDeadline);
    function eligibility() external view returns (address);
}

/// @title OfferBoard
/// @notice The only venue for selling position tokens at launch. A seller lists units at a price in
///         USDC per whole position token; buyers fill all or part. Positions never leave the seller's
///         wallet until a sale, so there is no escrow. Sales happen only after lock and before trade
///         stop, between eligible wallets. The pool contract enforces the same rules on every move.
contract OfferBoard is Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant UNIT = 1e6;       // position units per whole token (USDC has 6 decimals)
    uint16 public constant MAX_FEE_BPS = 500; // fee is capped at 5%

    struct Offer {
        address seller;
        uint256 positionId;
        uint256 units;     // remaining
        uint256 price;     // micro-USDC per whole token, e.g. 1_100_000 = 1.10 USDC
        uint64 expiry;
        bool active;
    }

    IPoolForBoard public immutable pool;
    IERC20 public immutable usdc;
    address public feeRecipient;
    uint16 public feeBps = 100; // 1% of the sale, paid out of the seller's proceeds

    uint256 public offerCount;
    mapping(uint256 => Offer) public offers;

    event Listed(uint256 indexed offerId, address indexed seller, uint256 indexed positionId, uint256 units, uint256 price, uint64 expiry);
    event Cancelled(uint256 indexed offerId);
    event Bought(uint256 indexed offerId, address indexed buyer, address indexed seller, uint256 units, uint256 cost, uint256 fee);
    event FeeChanged(uint16 feeBps, address feeRecipient);

    error NotAllowed();
    error NotEligible();
    error BadOffer();
    error OutsideWindow();
    error TooExpensive();

    constructor(address owner_, IPoolForBoard pool_, IERC20 usdc_, address feeRecipient_) Ownable(owner_) {
        pool = pool_;
        usdc = usdc_;
        feeRecipient = feeRecipient_;
    }

    function setFee(uint16 feeBps_, address feeRecipient_) external onlyOwner {
        require(feeBps_ <= MAX_FEE_BPS && feeRecipient_ != address(0), "bad fee");
        feeBps = feeBps_;
        feeRecipient = feeRecipient_;
        emit FeeChanged(feeBps_, feeRecipient_);
    }

    function pause() external onlyOwner { _pause(); }   // blocks new offers and buys; cancelling still works
    function unpause() external onlyOwner { _unpause(); }

    /// @notice List positions for sale. The seller must have approved this board on the pool.
    /// @param price micro-USDC per whole position token. A winning token redeems for more than 1 USDC;
    ///        a losing one for nothing.
    function list(uint256 roundId, uint8 side, uint256 units, uint256 price, uint64 expiry)
        external whenNotPaused returns (uint256 offerId)
    {
        if (side > 1 || units == 0 || price == 0) revert BadOffer();
        (uint8 state, uint64 lockTime, uint64 tradeStop, , ) = pool.roundInfo(roundId);
        if (state != 0 || block.timestamp < lockTime || block.timestamp >= tradeStop) revert OutsideWindow();
        if (expiry <= block.timestamp) revert BadOffer();
        if (expiry > tradeStop) expiry = tradeStop; // offers never outlive trading
        if (!_eligible(msg.sender)) revert NotEligible();
        uint256 id = roundId * 2 + side;
        if (!pool.isApprovedForAll(msg.sender, address(this))) revert NotAllowed();
        if (pool.balanceOf(msg.sender, id) < units) revert BadOffer();

        offerId = ++offerCount;
        offers[offerId] = Offer(msg.sender, id, units, price, expiry, true);
        emit Listed(offerId, msg.sender, id, units, price, expiry);
    }

    function cancel(uint256 offerId) external {
        Offer storage o = offers[offerId];
        if (!o.active || o.seller != msg.sender) revert NotAllowed();
        o.active = false;
        emit Cancelled(offerId);
    }

    function quote(uint256 offerId, uint256 units) public view returns (uint256 cost, uint256 fee) {
        cost = (units * offers[offerId].price + UNIT - 1) / UNIT; // buyers round up, so dust never favours them
        fee = (cost * feeBps) / 10_000;
    }

    /// @notice Buy all or part of an offer. maxCost protects against a changed or mistyped price.
    function buy(uint256 offerId, uint256 units, uint256 maxCost) external nonReentrant whenNotPaused {
        Offer storage o = offers[offerId];
        if (!o.active || units == 0 || units > o.units) revert BadOffer();
        if (o.seller == msg.sender) revert NotAllowed();
        if (block.timestamp >= o.expiry) revert OutsideWindow();
        uint256 roundId = o.positionId / 2;
        (uint8 state, uint64 lockTime, uint64 tradeStop, , ) = pool.roundInfo(roundId);
        if (state != 0 || block.timestamp < lockTime || block.timestamp >= tradeStop) revert OutsideWindow();
        if (!_eligible(msg.sender) || !_eligible(o.seller)) revert NotEligible();

        (uint256 cost, uint256 fee) = quote(offerId, units);
        if (cost > maxCost) revert TooExpensive();

        o.units -= units;
        if (o.units == 0) o.active = false;

        address seller = o.seller;
        uint256 id = o.positionId;
        usdc.safeTransferFrom(msg.sender, seller, cost - fee);
        if (fee > 0) usdc.safeTransferFrom(msg.sender, feeRecipient, fee);
        pool.safeTransferFrom(seller, msg.sender, id, units, ""); // reverts if the seller no longer holds enough
        emit Bought(offerId, msg.sender, seller, units, cost, fee);
    }

    function _eligible(address who) private view returns (bool) {
        return IEligibility(pool.eligibility()).isEligible(who);
    }
}
