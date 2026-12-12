// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IEligibility} from "./IEligibility.sol";

/// @dev A meme's token and curve. The pool sends half of a meme's creator reward here for buy-and-burn.
interface IMemeCurve {
    function depositBuyback(uint256 amount) external;
}

/// @title GridPool
/// @notice Pooled UP/DOWN rounds. One round = one market and one session. Winners split the losing
///         side's pool after a fee. Positions are ERC-1155 tokens (id = roundId * 2 + side) that can
///         only move through the Offer Board, after lock, until open transfers are switched on.
contract GridPool is ERC1155, Ownable, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ---- types -------------------------------------------------------------------------------
    uint8 public constant UP = 0;
    uint8 public constant DOWN = 1;
    uint8 public constant FLAT = 2; // outcome only

    enum State { Open, Final, Void }

    struct Round {
        bytes32 market;
        uint64 lockTime;       // entries and withdrawals stop
        uint64 tradeStop;      // Offer Board sales stop
        uint64 closeTime;      // when the settling price is set
        uint64 resultDeadline; // always closeTime + 48 hours; anyone may refund after this if no result is final
        State state;
        uint8 outcome;         // UP, DOWN or FLAT (valid when Final)
        bool seeded;
        uint16 feeBps;         // snapshot at creation
        uint16 creatorBps;     // snapshot at creation
        uint256[2] pool;       // totals per side, including seed
        uint256 playerStake;   // all player stakes, excluding seed (both sides)
        uint256 distributable; // winnings pot after fee (Final, non-flat)
        uint256 fee;
        uint256 creatorPool;
        uint256 creatorClaimed;
        uint256 paidWin;
        uint256[2] redeemed;   // position units redeemed per side
        bool platformClaimed;
        uint64 creatorClaimEnd;
    }

    struct Meme {
        address creator;
        bytes32 market;
        uint8 side;
        bool hidden;
        address curve; // 0 for a meme without a token
    }

    struct Entry {
        uint256 amount;
        uint256 meme; // 0 = none
    }

    // ---- storage -----------------------------------------------------------------------------
    IERC20 public immutable usdc;
    IEligibility public eligibility;
    address public settlement;  // posts final results (the Settlement contract; an EOA in tests)
    address public board;       // Offer Board, the only mover of positions at launch
    address public treasury;    // receives the platform's fee and seed returns
    address public memeFactory; // the only contract that may register memes on behalf of creators
    bool public openTransfers;  // one-way switch for a future release

    uint256 public seedPerSide;
    uint256 public constant MIN_STAKE = 1e6; // 1 USDC
    uint16 public feeBps = 500;              // 5% of the losing pool
    uint16 public creatorBps = 4000;         // 40% of the fee
    uint256 public constant MIN_BACKERS = 3;
    uint64 public constant CREATOR_CLAIM_WINDOW = 30 days;
    uint64 public constant RESULT_WINDOW = 48 hours;

    uint256 public roundCount;
    uint256 public memeCount;
    mapping(uint256 => Round) private _rounds;
    mapping(uint256 => Meme) public memes;
    mapping(uint256 => mapping(address => mapping(uint8 => Entry))) public entries; // round => wallet => side
    mapping(uint256 => mapping(uint256 => uint256)) public memeStake;   // round => meme => stake from non-creators
    mapping(uint256 => mapping(uint256 => uint256)) public memeBackers; // round => meme => distinct non-creator backers
    mapping(uint256 => mapping(uint256 => bool)) public creatorClaimedFor;

    // ---- events ------------------------------------------------------------------------------
    event RoundCreated(uint256 indexed roundId, bytes32 indexed market, uint64 lockTime, uint64 tradeStop, uint64 closeTime);
    event SeedSkipped(uint256 indexed roundId);
    event MemeRegistered(uint256 indexed memeId, address indexed creator, bytes32 indexed market, uint8 side);
    event MemeHidden(uint256 indexed memeId, bool hidden);
    event Staked(uint256 indexed roundId, address indexed player, uint8 side, uint256 amount, uint256 indexed memeId);
    event Withdrawn(uint256 indexed roundId, address indexed player, uint8 side, uint256 amount);
    event Finalized(uint256 indexed roundId, uint8 outcome, uint256 fee);
    event Voided(uint256 indexed roundId);
    event Redeemed(uint256 indexed roundId, address indexed holder, uint8 side, uint256 units, uint256 payout);
    event CreatorClaimed(uint256 indexed roundId, uint256 indexed memeId, address indexed creator, uint256 amount);
    event PlatformClaimed(uint256 indexed roundId, uint256 amount);
    event OpenTransfersEnabled();

    // ---- errors ------------------------------------------------------------------------------
    error NotEligible();
    error WrongState();
    error TooLate();
    error TooEarly();
    error BadSide();
    error BadAmount();
    error NotAllowed();
    error UnknownMeme();
    error OnlyFactory();

    constructor(
        address owner_,
        IERC20 usdc_,
        IEligibility eligibility_,
        address settlement_,
        address treasury_,
        uint256 seedPerSide_
    ) ERC1155("") Ownable(owner_) {
        usdc = usdc_;
        eligibility = eligibility_;
        settlement = settlement_;
        treasury = treasury_;
        seedPerSide = seedPerSide_;
    }

    // ---- admin -------------------------------------------------------------------------------
    function setBoard(address board_) external onlyOwner { board = board_; }
    function setMemeFactory(address f) external onlyOwner { memeFactory = f; }
    /// @notice A separate hot key that may only open rounds, so the owner key stays cold.
    address public scheduler;
    function setScheduler(address s_) external onlyOwner { scheduler = s_; }
    function setSettlement(address s) external onlyOwner { settlement = s; }
    function setEligibility(IEligibility e) external onlyOwner { eligibility = e; }
    function setTreasury(address t) external onlyOwner { treasury = t; }
    function setSeed(uint256 s) external onlyOwner { seedPerSide = s; }
    function setFees(uint16 feeBps_, uint16 creatorBps_) external onlyOwner {
        require(feeBps_ <= 2000 && creatorBps_ <= 10000, "fee out of range");
        feeBps = feeBps_;
        creatorBps = creatorBps_;
    }
    function pause() external onlyOwner { _pause(); }   // blocks new entries only
    function unpause() external onlyOwner { _unpause(); }
    function hideMeme(uint256 memeId, bool hidden) external onlyOwner {
        memes[memeId].hidden = hidden;
        emit MemeHidden(memeId, hidden);
    }
    function enableOpenTransfers() external onlyOwner { // cannot be switched back
        openTransfers = true;
        emit OpenTransfersEnabled();
    }

    /// @notice Scheduler (owner) opens a round for one market and session.
    ///         The refund deadline is fixed at closeTime + 48 hours, so it cannot drift from the close.
    function createRound(bytes32 market, uint64 lockTime, uint64 tradeStop, uint64 closeTime)
        external returns (uint256 roundId)
    {
        require(msg.sender == owner() || msg.sender == scheduler, "not scheduler");
        require(lockTime > block.timestamp && tradeStop >= lockTime && closeTime > tradeStop, "bad times");
        roundId = ++roundCount;
        Round storage r = _rounds[roundId];
        r.market = market;
        r.lockTime = lockTime;
        r.tradeStop = tradeStop;
        r.closeTime = closeTime;
        r.resultDeadline = closeTime + RESULT_WINDOW;
        r.feeBps = feeBps;
        r.creatorBps = creatorBps;
        emit RoundCreated(roundId, market, lockTime, tradeStop, closeTime);
    }

    // ---- memes -------------------------------------------------------------------------------
    /// @notice Anyone can register a meme for free: a market and a permanent side.
    function registerMeme(bytes32 market, uint8 side) external returns (uint256 memeId) {
        if (side > DOWN) revert BadSide();
        if (!eligibility.isEligible(msg.sender)) revert NotEligible();
        memeId = ++memeCount;
        memes[memeId] = Meme(msg.sender, market, side, false, address(0));
        emit MemeRegistered(memeId, msg.sender, market, side);
    }

    /// @notice Used by the meme factory so the real creator, not the factory, owns the meme.
    function registerMemeFor(address creator, bytes32 market, uint8 side) external returns (uint256 memeId) {
        if (msg.sender != memeFactory) revert OnlyFactory();
        if (side > DOWN) revert BadSide();
        if (!eligibility.isEligible(creator)) revert NotEligible();
        memeId = ++memeCount;
        memes[memeId] = Meme(creator, market, side, false, address(0));
        emit MemeRegistered(memeId, creator, market, side);
    }

    /// @notice Attach a token and curve to a meme, once.
    function setMemeCurve(uint256 memeId, address curve) external {
        if (msg.sender != memeFactory) revert OnlyFactory();
        Meme storage m = memes[memeId];
        if (m.creator == address(0) || m.curve != address(0) || curve == address(0)) revert NotAllowed();
        m.curve = curve;
    }

    // ---- play --------------------------------------------------------------------------------
    /// @param memeId 0 for none. A wallet's stake on one side of one round is tied to one meme.
    function stake(uint256 roundId, uint8 side, uint256 amount, uint256 memeId)
        external nonReentrant whenNotPaused
    {
        Round storage r = _rounds[roundId];
        if (r.state != State.Open) revert WrongState();
        if (block.timestamp >= r.lockTime) revert TooLate();
        if (side > DOWN) revert BadSide();
        if (amount < MIN_STAKE) revert BadAmount();
        if (!eligibility.isEligible(msg.sender)) revert NotEligible();

        Entry storage e = entries[roundId][msg.sender][side];
        if (memeId != 0) {
            Meme storage m = memes[memeId];
            if (m.creator == address(0)) revert UnknownMeme();
            if (m.hidden || m.market != r.market || m.side != side) revert NotAllowed();
        }
        if (e.amount > 0 && e.meme != memeId) revert NotAllowed();

        if (!r.seeded) {
            r.seeded = true;
            if (seedPerSide > 0) {
                if (treasuryCanSeed()) {
                    usdc.safeTransferFrom(treasury, address(this), seedPerSide * 2);
                    r.pool[UP] += seedPerSide;
                    r.pool[DOWN] += seedPerSide;
                    _mint(treasury, _id(roundId, UP), seedPerSide, "");
                    _mint(treasury, _id(roundId, DOWN), seedPerSide, "");
                } else {
                    emit SeedSkipped(roundId); // an unseeded round still settles and refunds safely
                }
            }
        }

        usdc.safeTransferFrom(msg.sender, address(this), amount);
        r.pool[side] += amount;
        r.playerStake += amount;
        if (e.amount == 0) e.meme = memeId;
        e.amount += amount;
        _mint(msg.sender, _id(roundId, side), amount, "");

        if (memeId != 0 && memes[memeId].creator != msg.sender) {
            if (e.amount == amount) memeBackers[roundId][memeId] += 1;
            memeStake[roundId][memeId] += amount;
        }
        emit Staked(roundId, msg.sender, side, amount, memeId);
    }

    /// @notice Full or partial withdrawal until lock. Works while paused.
    function withdraw(uint256 roundId, uint8 side, uint256 amount) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (r.state != State.Open) revert WrongState();
        if (block.timestamp >= r.lockTime) revert TooLate();
        Entry storage e = entries[roundId][msg.sender][side];
        if (amount == 0 || amount > e.amount) revert BadAmount();

        e.amount -= amount;
        r.pool[side] -= amount;
        r.playerStake -= amount;
        uint256 memeId = e.meme;
        if (memeId != 0 && memes[memeId].creator != msg.sender) {
            memeStake[roundId][memeId] -= amount;
            if (e.amount == 0) memeBackers[roundId][memeId] -= 1;
        }
        if (e.amount == 0) e.meme = 0;
        _burn(msg.sender, _id(roundId, side), amount);
        usdc.safeTransfer(msg.sender, amount);
        emit Withdrawn(roundId, msg.sender, side, amount);
    }

    // ---- settlement --------------------------------------------------------------------------
    /// @notice Final result from the Settlement contract. outcome: UP, DOWN or FLAT.
    function finalize(uint256 roundId, uint8 outcome) external {
        if (msg.sender != settlement) revert NotAllowed();
        Round storage r = _rounds[roundId];
        if (r.state != State.Open) revert WrongState();
        if (outcome > FLAT) revert BadSide();
        if (block.timestamp < r.lockTime) revert TooEarly();

        if (outcome == FLAT || r.pool[outcome] == 0 || r.pool[1 - outcome] == 0) {
            // nothing to split, or no winners: refund everyone 1:1
            r.state = State.Void;
            emit Voided(roundId);
            return;
        }
        uint256 losing = r.pool[1 - outcome];
        uint256 fee = (losing * r.feeBps) / 10_000;
        r.state = State.Final;
        r.outcome = outcome;
        r.fee = fee;
        r.distributable = r.pool[outcome] + losing - fee;
        r.creatorPool = (fee * r.creatorBps) / 10_000;
        r.creatorClaimEnd = uint64(block.timestamp) + CREATOR_CLAIM_WINDOW;
        emit Finalized(roundId, outcome, fee);
    }

    /// @notice Anyone can refund a round once the deadline passes with no final result.
    function refundRound(uint256 roundId) external {
        Round storage r = _rounds[roundId];
        if (r.state != State.Open) revert WrongState();
        if (block.timestamp < r.resultDeadline) revert TooEarly();
        r.state = State.Void;
        emit Voided(roundId);
    }

    /// @notice Burn position tokens for a payout (winners) or a 1:1 refund (void rounds).
    function redeem(uint256 roundId, uint8 side, uint256 units) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (side > DOWN || units == 0) revert BadAmount();
        uint256 payout;
        if (r.state == State.Void) {
            payout = units;
        } else if (r.state == State.Final) {
            if (side != r.outcome) revert WrongState(); // losing tokens pay nothing
            payout = (units * r.distributable) / r.pool[side];
            r.paidWin += payout;
        } else {
            revert WrongState();
        }
        r.redeemed[side] += units;
        _burn(msg.sender, _id(roundId, side), units);
        usdc.safeTransfer(msg.sender, payout);
        emit Redeemed(roundId, msg.sender, side, units, payout);
    }

    // ---- fees and creators -------------------------------------------------------------------
    /// @notice A creator claims a meme's share of the creator pool for a settled round.
    function claimCreator(uint256 roundId, uint256 memeId) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (r.state != State.Final) revert WrongState();
        if (block.timestamp > r.creatorClaimEnd) revert TooLate();
        Meme storage m = memes[memeId];
        if (m.creator != msg.sender) revert NotAllowed();
        if (creatorClaimedFor[roundId][memeId]) revert WrongState();
        if (memeBackers[roundId][memeId] < MIN_BACKERS || r.playerStake == 0) revert NotAllowed();
        creatorClaimedFor[roundId][memeId] = true;
        uint256 amount = (r.creatorPool * memeStake[roundId][memeId]) / r.playerStake;
        r.creatorClaimed += amount;
        if (m.curve != address(0)) {
            // A meme with a token: half to the creator, half buys back and burns the token.
            uint256 toCurve = amount / 2;
            usdc.safeTransfer(msg.sender, amount - toCurve);
            if (toCurve > 0) {
                usdc.forceApprove(m.curve, toCurve);
                IMemeCurve(m.curve).depositBuyback(toCurve);
            }
        } else {
            usdc.safeTransfer(msg.sender, amount);
        }
        emit CreatorClaimed(roundId, memeId, msg.sender, amount);
    }

    /// @notice Platform share of the fee (everything but the creator pool), once per round.
    function claimPlatform(uint256 roundId) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (r.state != State.Final || r.platformClaimed) revert WrongState();
        r.platformClaimed = true;
        uint256 amount = r.fee - r.creatorPool;
        usdc.safeTransfer(treasury, amount);
        emit PlatformClaimed(roundId, amount);
    }

    /// @notice After the creator window, the unclaimed creator share goes to the platform.
    function sweepCreatorRemainder(uint256 roundId) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (r.state != State.Final) revert WrongState();
        if (block.timestamp <= r.creatorClaimEnd) revert TooEarly();
        uint256 amount = r.creatorPool - r.creatorClaimed;
        r.creatorClaimed = r.creatorPool; // closes further claims
        if (amount > 0) usdc.safeTransfer(treasury, amount);
    }

    /// @notice Once every winning token is redeemed, payout rounding dust goes to the platform.
    ///         Winners are never swept: they can redeem for as long as they like.
    function sweepDust(uint256 roundId) external nonReentrant {
        Round storage r = _rounds[roundId];
        if (r.state != State.Final) revert WrongState();
        if (r.redeemed[r.outcome] != r.pool[r.outcome]) revert TooEarly();
        uint256 amount = r.distributable - r.paidWin;
        r.paidWin = r.distributable;
        if (amount > 0) usdc.safeTransfer(treasury, amount);
    }

    // ---- views -------------------------------------------------------------------------------
    function round(uint256 roundId) external view returns (Round memory) { return _rounds[roundId]; }
    /// @notice Compact view for the Settlement contract and the Offer Board.
    function roundInfo(uint256 roundId)
        external view
        returns (uint8 state, uint64 lockTime, uint64 tradeStop, uint64 closeTime, uint64 resultDeadline)
    {
        Round storage r = _rounds[roundId];
        return (uint8(r.state), r.lockTime, r.tradeStop, r.closeTime, r.resultDeadline);
    }
    function marketOf(uint256 roundId) external view returns (bytes32) { return _rounds[roundId].market; }
    function totalStaked(uint256 roundId) external view returns (uint256) {
        Round storage r = _rounds[roundId];
        return r.pool[UP] + r.pool[DOWN];
    }
    /// @notice The scheduler should check this before opening rounds.
    function treasuryCanSeed() public view returns (bool) {
        uint256 need = seedPerSide * 2;
        return usdc.balanceOf(treasury) >= need && usdc.allowance(treasury, address(this)) >= need;
    }
    function pools(uint256 roundId) external view returns (uint256 up, uint256 down) {
        Round storage r = _rounds[roundId];
        return (r.pool[UP], r.pool[DOWN]);
    }
    function positionId(uint256 roundId, uint8 side) external pure returns (uint256) { return _id(roundId, side); }

    function _id(uint256 roundId, uint8 side) private pure returns (uint256) { return roundId * 2 + side; }

    // ---- transfer rules ----------------------------------------------------------------------
    /// @dev Mints and burns are free. Wallet-to-wallet moves of positions are allowed only through the
    ///      Offer Board, after lock and before trade stop, to an eligible wallet, until open transfers
    ///      are enabled (then anyone, same time window and eligibility).
    function _update(address from, address to, uint256[] memory ids, uint256[] memory values)
        internal override
    {
        if (from != address(0) && to != address(0)) {
            if (!openTransfers && msg.sender != board) revert NotAllowed();
            if (!eligibility.isEligible(to)) revert NotEligible();
            for (uint256 i = 0; i < ids.length; i++) {
                Round storage r = _rounds[ids[i] / 2];
                if (r.state != State.Open || block.timestamp < r.lockTime || block.timestamp >= r.tradeStop) {
                    revert NotAllowed();
                }
            }
        }
        super._update(from, to, ids, values);
    }
}
