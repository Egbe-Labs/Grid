// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IMemeFactoryView {
    function treasury() external view returns (address);
    function paused() external view returns (bool);
}

interface IPoolEligibility {
    function eligibility() external view returns (address);
}

interface IEligibilityCheck {
    function isEligible(address account) external view returns (bool);
}

/// @title MemeCurve
/// @notice One meme's token (ERC-20) and its linear bonding curve, in a single contract. Speculative:
///         it never affects any round's result, payout or odds.
///
///   Price per whole token (micro-USDC):  P0 + 2 * sold / K_DIV, from 0.0001 USDC up to about 0.0401 USDC.
///   Cost to move supply from 0 to S:     C(S) = P0 * S / 1e18 + S^2 / K_DIV   (about 20,100 USDC for all 1M).
///
///   Solvency: buys pay at least C(new) - C(old) + 1 and sells receive exactly C(old) - C(new), so the
///   reserve never falls below C(sold). Buybacks only add to the reserve.
///   Fees: 1% of each trade, half to the creator and half to Grid, kept apart from the reserve.
///   Buyback: half of the meme's round reward arrives from the pool and is spent in small steps, at most
///   once an hour, buying tokens off the curve and burning them (they count as sold, so the price steps up).
contract MemeCurve is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_SUPPLY = 1_000_000e18;
    uint256 public constant P0 = 100;           // micro-USDC per whole token at zero supply
    uint256 public constant K_DIV = 50e36;
    uint16 public constant FEE_BPS = 100;       // 1% per trade
    uint64 public constant BUYBACK_INTERVAL = 1 hours;
    uint256 public constant MIN_BUYBACK_CHUNK = 1e6;   // 1 USDC
    uint256 public constant BUYBACK_CHUNK_DIV = 50;    // at most 2% of the reserve per step

    IERC20 public immutable usdc;
    address public immutable pool;
    address public immutable factory;
    address public immutable creator;
    uint256 public immutable memeId;
    string public imageURI;

    uint256 public sold;            // tokens sold along the curve, including burned ones (wei)
    uint256 public burned;          // tokens bought back and burned (wei)
    uint256 public reserve;         // USDC backing the curve
    uint256 public creatorFees;     // claimable by the creator
    uint256 public gridFees;        // claimable for the treasury
    uint256 public pendingBuyback;  // USDC waiting to be spent on buy-and-burn
    uint64 public lastBuyback;

    event Bought(address indexed buyer, uint256 tokens, uint256 spent, uint256 fee);
    event Sold(address indexed seller, uint256 tokens, uint256 received, uint256 fee);
    event BuybackQueued(uint256 amount, uint256 pending);
    event BuybackExecuted(uint256 spent, uint256 tokensBurned, uint256 pending);
    event FeesClaimed(address indexed to, uint256 amount, bool creatorShare);

    error NotAllowed();
    error NotEligible();
    error Slippage();
    error Paused();
    error TooEarly();
    error NothingToDo();

    constructor(
        string memory name_,
        string memory symbol_,
        string memory imageURI_,
        IERC20 usdc_,
        address pool_,
        address factory_,
        address creator_,
        uint256 memeId_
    ) ERC20(name_, symbol_) {
        usdc = usdc_;
        pool = pool_;
        factory = factory_;
        creator = creator_;
        memeId = memeId_;
        imageURI = imageURI_;
    }

    // ---- curve maths --------------------------------------------------------------------------
    function cost(uint256 s) public pure returns (uint256) {
        return (P0 * s) / 1e18 + (s * s) / K_DIV;
    }

    /// @notice Current price of one whole token, in micro-USDC.
    function price() public view returns (uint256) {
        return P0 + (2 * sold * 1e18) / K_DIV;
    }

    /// @dev What a buyer of `tokens` pays before fee. Always at least 1 for a non-zero amount.
    function _buyCost(uint256 tokens) private view returns (uint256) {
        return cost(sold + tokens) - cost(sold) + 1;
    }

    /// @dev Largest amount of tokens whose cost plus fee fits in `budget`.
    function _tokensFor(uint256 budget, bool withFee) private view returns (uint256 tokens, uint256 spent, uint256 fee) {
        uint256 lo = 0;
        uint256 hi = MAX_SUPPLY - sold;
        while (lo < hi) {
            uint256 mid = lo + (hi - lo + 1) / 2;
            uint256 c = _buyCost(mid);
            uint256 f = withFee ? (c * FEE_BPS + 9_999) / 10_000 : 0;
            if (c + f <= budget) lo = mid; else hi = mid - 1;
        }
        tokens = lo;
        if (tokens > 0) {
            spent = _buyCost(tokens);
            fee = withFee ? (spent * FEE_BPS + 9_999) / 10_000 : 0;
        }
    }

    function quoteBuy(uint256 budget) external view returns (uint256 tokens, uint256 spent, uint256 fee) {
        return _tokensFor(budget, true);
    }

    function quoteSell(uint256 tokens) public view returns (uint256 received, uint256 fee) {
        if (tokens == 0 || tokens > sold) return (0, 0);
        uint256 gross = cost(sold) - cost(sold - tokens);
        fee = (gross * FEE_BPS) / 10_000;
        received = gross - fee;
    }

    // ---- trading ------------------------------------------------------------------------------
    /// @notice Spend up to `budget` USDC (cost plus 1% fee). Unspent budget is never taken.
    function buy(uint256 budget, uint256 minTokens) external nonReentrant returns (uint256 tokens) {
        if (IMemeFactoryView(factory).paused()) revert Paused();
        if (!_eligible(msg.sender)) revert NotEligible();
        (uint256 t, uint256 spent, uint256 fee) = _tokensFor(budget, true);
        if (t == 0 || t < minTokens) revert Slippage();
        usdc.safeTransferFrom(msg.sender, address(this), spent + fee);
        sold += t;
        reserve += spent;
        _accrue(fee);
        _mint(msg.sender, t);
        emit Bought(msg.sender, t, spent, fee);
        return t;
    }

    /// @notice Sell tokens back to the curve. Always open, including to wallets that are no longer eligible.
    function sell(uint256 tokens, uint256 minUsdc) external nonReentrant returns (uint256 received) {
        (uint256 net, uint256 fee) = quoteSell(tokens);
        if (net == 0 || net < minUsdc) revert Slippage();
        uint256 gross = net + fee;
        sold -= tokens;
        reserve -= gross;
        _burn(msg.sender, tokens); // reverts if the seller holds fewer tokens
        _accrue(fee);
        usdc.safeTransfer(msg.sender, net);
        emit Sold(msg.sender, tokens, net, fee);
        return net;
    }

    function _accrue(uint256 fee) private {
        uint256 half = fee / 2;
        creatorFees += half;
        gridFees += fee - half;
    }

    // ---- fees ---------------------------------------------------------------------------------
    function claimCreatorFees() external nonReentrant {
        if (msg.sender != creator) revert NotAllowed();
        uint256 amount = creatorFees;
        if (amount == 0) revert NothingToDo();
        creatorFees = 0;
        usdc.safeTransfer(creator, amount);
        emit FeesClaimed(creator, amount, true);
    }

    function claimGridFees() external nonReentrant {
        uint256 amount = gridFees;
        if (amount == 0) revert NothingToDo();
        gridFees = 0;
        address to = IMemeFactoryView(factory).treasury();
        usdc.safeTransfer(to, amount);
        emit FeesClaimed(to, amount, false);
    }

    // ---- buy and burn -------------------------------------------------------------------------
    /// @notice Called by the pool when the creator claims a round reward: half of it lands here.
    function depositBuyback(uint256 amount) external nonReentrant {
        if (msg.sender != pool) revert NotAllowed();
        usdc.safeTransferFrom(msg.sender, address(this), amount);
        pendingBuyback += amount;
        emit BuybackQueued(amount, pendingBuyback);
    }

    /// @notice Anyone can spend queued buyback funds, one small step an hour: buy tokens and burn them.
    function executeBuyback() external nonReentrant {
        if (pendingBuyback == 0) revert NothingToDo();
        if (block.timestamp < lastBuyback + BUYBACK_INTERVAL) revert TooEarly();
        lastBuyback = uint64(block.timestamp);

        uint256 chunk = reserve / BUYBACK_CHUNK_DIV;
        if (chunk < MIN_BUYBACK_CHUNK) chunk = MIN_BUYBACK_CHUNK;
        if (chunk > pendingBuyback) chunk = pendingBuyback;

        if (sold >= MAX_SUPPLY) { // nothing left to buy: the money simply backs the curve
            reserve += pendingBuyback;
            pendingBuyback = 0;
            emit BuybackExecuted(0, 0, 0);
            return;
        }
        (uint256 t, uint256 spent, ) = _tokensFor(chunk, false);
        if (t == 0) revert NothingToDo();
        sold += t;
        burned += t;
        reserve += spent;
        pendingBuyback -= spent;
        emit BuybackExecuted(spent, t, pendingBuyback);
    }

    // ---- rules --------------------------------------------------------------------------------
    function _eligible(address who) private view returns (bool) {
        return IEligibilityCheck(IPoolEligibility(pool).eligibility()).isEligible(who);
    }

    /// @dev Wallet-to-wallet transfers go only to eligible wallets. Mints, burns and sells are not blocked.
    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && !_eligible(to)) revert NotEligible();
        super._update(from, to, value);
    }
}
