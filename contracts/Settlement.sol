// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IGridPoolSettle {
    function finalize(uint256 roundId, uint8 outcome) external;
    function roundInfo(uint256 roundId)
        external view
        returns (uint8 state, uint64 lockTime, uint64 tradeStop, uint64 closeTime, uint64 resultDeadline);
    function totalStaked(uint256 roundId) external view returns (uint256);
    function marketOf(uint256 roundId) external view returns (bytes32);
}

/// @title Settlement
/// @notice Bonded results, hardened against wrong ones. Defences, in the order a result meets them:
///   1. Continuity: a round's starting value must equal the previous round's final closing value for
///      the same market, so a reporter can only move the closing value, which is checked by 2-4.
///   2. Large-move guard: a closing value far from the start needs signer approval, never auto-finalizes.
///   3. Dual-source attestation (optional, recommended): a second approved reporter, reading an
///      independent source, must confirm before the challenge window opens. Disagreement becomes a
///      dispute automatically, with no outside challenger needed.
///   4. Bonded challenge by anyone, scaled to the pool, then a 3-of-5 signer decision.
///   5. Signer veto inside the window, and signer approval for flagged or unattested results.
///   6. Slashing: a reporter overturned in a dispute loses the bond and the allowlist spot.
///   7. The pool's own 48 hour refund backstops everything.
contract Settlement is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    uint8 public constant UP = 0;
    uint8 public constant DOWN = 1;
    uint8 public constant FLAT = 2;

    uint64 public constant REPORT_DELAY = 30 minutes;   // reporting opens this long after the close
    uint64 public constant ATTEST_WINDOW = 3 hours;     // time for a second source to confirm
    uint64 public constant CHALLENGE_WINDOW = 2 hours;
    uint64 public constant MANUAL_DELAY = 24 hours;     // signers may step in if nobody reported by then
    uint64 public constant SIGNER_DELAY = 48 hours;     // notice before a new signer group takes over
    uint256 public constant SIGNERS = 5;
    uint256 public constant THRESHOLD = 3;
    int256 public constant VALUE_LIMIT = int256(1) << 127;

    // Order matters for tooling: Attested is appended so earlier values keep their numbers.
    enum Status { None, Reported, Challenged, Resolved, Attested }
    enum Choice { None, ReporterClaim, ChallengerClaim, Void }

    struct Claim {
        uint8 outcome;
        bool hasValues;      // false when only the result is published
        int256 startValue;
        int256 closeValue;
        bytes32 evidence;    // fingerprint of the source records
    }

    struct Case {
        Status status;
        bool manual;         // opened by a signer because nobody reported
        bool needsAttest;    // a second source was required when this result was reported
        uint8 flagReason;    // 0 none, 1 continuity broken, 2 large move, 3 result-only without a second source
        address reporter;
        address attester;
        address challenger;
        uint64 reportedAt;
        uint64 windowEnd;    // challenges and vetoes are open until this time
        uint256 bond;        // bond size fixed when the result was reported
        Claim reporterClaim;
        Claim challengerClaim;
        uint8[4] votes;      // tally by Choice
    }

    IGridPoolSettle public immutable pool;
    IERC20 public immutable usdc;

    // bond = clamp(totalStaked * bondBps / 10000, minBond, maxBond)
    uint256 public minBond;
    uint256 public maxBond;
    uint16 public bondBps;

    uint8 public attestationsRequired = 1;  // 1 = single source, 2 = two independent sources
    uint16 public defaultMaxMoveBps = 2000; // 20%
    mapping(bytes32 => uint16) public maxMoveBps;       // per-market override, 0 = default
    mapping(bytes32 => int256) public lastClose;        // last cleanly finalized closing value per market
    mapping(bytes32 => bool) public hasLast;

    mapping(address => bool) public isReporter;
    address[] private _signers;
    mapping(address => bool) public isSigner;
    address[] private _pendingSigners;
    uint64 public pendingSignersEta;
    uint256 public openDisputes; // signer changes are frozen while any dispute is open

    mapping(uint256 => Case) private _cases;
    mapping(uint256 => mapping(address => bool)) public hasVoted;

    event Reported(uint256 indexed roundId, address indexed reporter, uint8 outcome, int256 startValue, int256 closeValue, bytes32 evidence, uint256 bond, uint8 flagReason);
    event Attested(uint256 indexed roundId, address indexed attester, bytes32 evidence);
    event Challenged(uint256 indexed roundId, address indexed challenger, uint8 outcome, int256 startValue, int256 closeValue, bytes32 evidence);
    event ManualProposed(uint256 indexed roundId, address indexed signer, uint8 outcome, bytes32 evidence);
    event Voted(uint256 indexed roundId, address indexed signer, Choice choice);
    event Resolved(uint256 indexed roundId, uint8 outcome, bool voided);
    event ReporterSlashed(address indexed reporter, uint256 indexed roundId);
    event BondsReleased(uint256 indexed roundId);
    event SignersQueued(address[] signers, uint64 eta);
    event SignersApplied(address[] signers);
    event SignersCancelled();

    error NotAllowed();
    error WrongStatus();
    error TooEarly();
    error TooLate();
    error BadOutcome();

    constructor(address owner_, IGridPoolSettle pool_, IERC20 usdc_, uint256 minBond_, uint256 maxBond_, uint16 bondBps_)
        Ownable(owner_)
    {
        require(minBond_ <= maxBond_ && bondBps_ <= 5000, "bad bond");
        pool = pool_;
        usdc = usdc_;
        minBond = minBond_;
        maxBond = maxBond_;
        bondBps = bondBps_;
    }

    // ---- admin (owner should be a multisig) ---------------------------------------------------
    function setReporter(address who, bool allowed) external onlyOwner { isReporter[who] = allowed; }

    /// @notice Applies to results reported from now on. Existing cases keep their bond.
    function setBond(uint256 minBond_, uint256 maxBond_, uint16 bondBps_) external onlyOwner {
        require(minBond_ <= maxBond_ && bondBps_ <= 5000, "bad bond");
        minBond = minBond_;
        maxBond = maxBond_;
        bondBps = bondBps_;
    }

    /// @notice 1 = one source is enough; 2 = a second approved reporter must confirm. Applies to new reports.
    function setAttestationsRequired(uint8 n) external onlyOwner {
        require(n == 1 || n == 2, "1 or 2");
        attestationsRequired = n;
    }

    function setMaxMove(bytes32 market, uint16 bps) external onlyOwner {
        require(bps <= 10_000, "bps");
        maxMoveBps[market] = bps;
    }

    function setDefaultMaxMove(uint16 bps) external onlyOwner {
        require(bps > 0 && bps <= 10_000, "bps");
        defaultMaxMoveBps = bps;
    }

    /// @notice First-time setup only. Later changes go through queueSigners and applySigners.
    function setSigners(address[] calldata signers_) external onlyOwner {
        require(_signers.length == 0, "already set");
        _validSigners(signers_);
        _install(signers_);
    }

    /// @notice Announce a new signer group. It can take over only after 48 hours and never during a dispute.
    function queueSigners(address[] calldata signers_) external onlyOwner {
        require(_signers.length != 0, "use setSigners");
        _validSigners(signers_);
        _pendingSigners = signers_;
        pendingSignersEta = uint64(block.timestamp) + SIGNER_DELAY;
        emit SignersQueued(signers_, pendingSignersEta);
    }

    function cancelSigners() external onlyOwner {
        delete _pendingSigners;
        pendingSignersEta = 0;
        emit SignersCancelled();
    }

    function applySigners() external onlyOwner {
        require(pendingSignersEta != 0, "nothing queued");
        if (block.timestamp < pendingSignersEta) revert TooEarly();
        require(openDisputes == 0, "dispute open");
        address[] memory next = _pendingSigners;
        delete _pendingSigners;
        pendingSignersEta = 0;
        _install(next);
    }

    function _validSigners(address[] memory s) private pure {
        require(s.length == SIGNERS, "need 5 signers");
        for (uint256 i = 0; i < s.length; i++) {
            require(s[i] != address(0), "bad signer");
            for (uint256 j = 0; j < i; j++) require(s[i] != s[j], "bad signer");
        }
    }

    function _install(address[] memory s) private {
        for (uint256 i = 0; i < _signers.length; i++) isSigner[_signers[i]] = false;
        delete _signers;
        for (uint256 i = 0; i < s.length; i++) {
            isSigner[s[i]] = true;
            _signers.push(s[i]);
        }
        emit SignersApplied(s);
    }

    // ---- views --------------------------------------------------------------------------------
    function signers() external view returns (address[] memory) { return _signers; }
    function pendingSigners() external view returns (address[] memory) { return _pendingSigners; }
    function getCase(uint256 roundId) external view returns (Case memory) { return _cases[roundId]; }

    function bondFor(uint256 roundId) public view returns (uint256 b) {
        b = (pool.totalStaked(roundId) * bondBps) / 10_000;
        if (b < minBond) b = minBond;
        if (b > maxBond) b = maxBond;
    }

    /// @notice True when only the signers can move this result forward (flagged, or no second source in time).
    function needsApproval(uint256 roundId) public view returns (bool) {
        Case storage k = _cases[roundId];
        if (k.status != Status.Reported && k.status != Status.Attested) return false;
        return k.flagReason != 0 || (k.status == Status.Reported && k.needsAttest && block.timestamp >= k.windowEnd);
    }

    // ---- reporting ----------------------------------------------------------------------------
    /// @notice Post the starting and closing values. The result is derived from them.
    function report(uint256 roundId, int256 startValue, int256 closeValue, bytes32 evidence) external nonReentrant {
        _report(roundId, _claimFromValues(startValue, closeValue, evidence));
    }

    /// @notice Post only the result and a fingerprint, where a supplier forbids publishing values.
    ///         Without a second source this always needs signer approval.
    function reportOutcome(uint256 roundId, uint8 outcome, bytes32 evidence) external nonReentrant {
        if (outcome > FLAT) revert BadOutcome();
        _report(roundId, Claim(outcome, false, 0, 0, evidence));
    }

    function _claimFromValues(int256 startValue, int256 closeValue, bytes32 evidence) private pure returns (Claim memory) {
        require(startValue > -VALUE_LIMIT && startValue < VALUE_LIMIT && closeValue > -VALUE_LIMIT && closeValue < VALUE_LIMIT, "value range");
        uint8 outcome = closeValue > startValue ? UP : (closeValue < startValue ? DOWN : FLAT);
        return Claim(outcome, true, startValue, closeValue, evidence);
    }

    function _report(uint256 roundId, Claim memory c) private {
        if (!isReporter[msg.sender]) revert NotAllowed();
        Case storage k = _cases[roundId];
        if (k.status != Status.None) revert WrongStatus();
        (uint8 state, , , uint64 closeTime, ) = pool.roundInfo(roundId);
        if (state != 0) revert WrongStatus();
        if (block.timestamp < closeTime + REPORT_DELAY) revert TooEarly();

        bool two = attestationsRequired >= 2;
        uint8 reason = _flag(roundId, c, two);
        uint256 b = bondFor(roundId);
        usdc.safeTransferFrom(msg.sender, address(this), b);

        k.status = Status.Reported;
        k.reporter = msg.sender;
        k.reportedAt = uint64(block.timestamp);
        k.windowEnd = uint64(block.timestamp) + (two ? ATTEST_WINDOW : CHALLENGE_WINDOW);
        k.needsAttest = two;
        k.flagReason = reason;
        k.bond = b;
        k.reporterClaim = c;
        emit Reported(roundId, msg.sender, c.outcome, c.startValue, c.closeValue, c.evidence, b, reason);
    }

    /// @dev Reasons a result cannot finalize on the clock alone.
    function _flag(uint256 roundId, Claim memory c, bool two) private view returns (uint8) {
        if (!c.hasValues) return two ? 0 : 3;
        bytes32 market = pool.marketOf(roundId);
        if (hasLast[market] && lastClose[market] != c.startValue) return 1;
        if (c.startValue <= 0) return 2;
        uint256 diff = c.closeValue > c.startValue ? uint256(c.closeValue - c.startValue) : uint256(c.startValue - c.closeValue);
        uint256 limit = maxMoveBps[market] == 0 ? defaultMaxMoveBps : maxMoveBps[market];
        if ((diff * 10_000) / uint256(c.startValue) > limit) return 2;
        return 0;
    }

    /// @notice A second approved reporter, reading an independent source, confirms the result.
    ///         If their result differs, it opens a dispute at once with them as the challenger.
    function attest(uint256 roundId, int256 startValue, int256 closeValue, bytes32 evidence) external nonReentrant {
        _attest(roundId, _claimFromValues(startValue, closeValue, evidence));
    }

    function attestOutcome(uint256 roundId, uint8 outcome, bytes32 evidence) external nonReentrant {
        if (outcome > FLAT) revert BadOutcome();
        _attest(roundId, Claim(outcome, false, 0, 0, evidence));
    }

    function _attest(uint256 roundId, Claim memory c) private {
        if (!isReporter[msg.sender]) revert NotAllowed();
        Case storage k = _cases[roundId];
        if (k.status != Status.Reported || !k.needsAttest) revert WrongStatus();
        if (msg.sender == k.reporter) revert NotAllowed();
        if (block.timestamp >= k.windowEnd) revert TooLate();
        _requireOpenRound(roundId);

        usdc.safeTransferFrom(msg.sender, address(this), k.bond);
        if (c.outcome == k.reporterClaim.outcome) {
            k.attester = msg.sender;
            k.status = Status.Attested;
            k.windowEnd = uint64(block.timestamp) + CHALLENGE_WINDOW;
            emit Attested(roundId, msg.sender, c.evidence);
        } else {
            _openDispute(roundId, k, msg.sender, c);
        }
    }

    /// @notice Anyone can dispute inside the window by posting a different result and a matching bond.
    function challenge(uint256 roundId, int256 startValue, int256 closeValue, bytes32 evidence) external nonReentrant {
        _challenge(roundId, _claimFromValues(startValue, closeValue, evidence));
    }

    function challengeOutcome(uint256 roundId, uint8 outcome, bytes32 evidence) external nonReentrant {
        if (outcome > FLAT) revert BadOutcome();
        _challenge(roundId, Claim(outcome, false, 0, 0, evidence));
    }

    function _challenge(uint256 roundId, Claim memory c) private {
        Case storage k = _cases[roundId];
        if (k.status != Status.Reported && k.status != Status.Attested) revert WrongStatus();
        if (block.timestamp >= k.windowEnd) revert TooLate();
        if (c.outcome == k.reporterClaim.outcome) revert BadOutcome(); // a dispute must change the result
        _requireOpenRound(roundId);
        usdc.safeTransferFrom(msg.sender, address(this), k.bond);
        _openDispute(roundId, k, msg.sender, c);
    }

    function _openDispute(uint256 roundId, Case storage k, address challenger, Claim memory c) private {
        k.status = Status.Challenged;
        k.challenger = challenger;
        k.challengerClaim = c;
        openDisputes += 1;
        emit Challenged(roundId, challenger, c.outcome, c.startValue, c.closeValue, c.evidence);
    }

    /// @notice A result nobody disputed becomes final when its window ends. Anyone can call.
    ///         Flagged results and results still missing a second source cannot take this path.
    function finalizeUnchallenged(uint256 roundId) external nonReentrant {
        Case storage k = _cases[roundId];
        bool ready = k.status == Status.Attested || (k.status == Status.Reported && !k.needsAttest);
        if (!ready) revert WrongStatus();
        if (k.flagReason != 0) revert NotAllowed(); // signers must approve these
        if (block.timestamp < k.windowEnd) revert TooEarly();
        k.status = Status.Resolved;
        _payUpheld(k);
        _recordClose(roundId, k.reporterClaim);
        pool.finalize(roundId, k.reporterClaim.outcome);
        emit Resolved(roundId, k.reporterClaim.outcome, false);
    }

    // ---- disputes, vetoes, approvals and missing results --------------------------------------
    /// @notice If nobody has reported 24 hours after the close, a signer can put a result to a vote.
    function proposeManual(uint256 roundId, uint8 outcome, bytes32 evidence) external {
        if (!isSigner[msg.sender]) revert NotAllowed();
        if (outcome > FLAT) revert BadOutcome();
        Case storage k = _cases[roundId];
        if (k.status != Status.None) revert WrongStatus();
        (uint8 state, , , uint64 closeTime, ) = pool.roundInfo(roundId);
        if (state != 0) revert WrongStatus();
        if (block.timestamp < closeTime + MANUAL_DELAY) revert TooEarly();
        k.status = Status.Challenged;
        k.manual = true;
        k.reporterClaim = Claim(outcome, false, 0, 0, evidence);
        openDisputes += 1;
        emit ManualProposed(roundId, msg.sender, outcome, evidence);
    }

    /// @notice 3-of-5 signers decide.
    ///   In a dispute: ReporterClaim, ChallengerClaim or Void.
    ///   On a result nobody has disputed: Void (a veto) while its window is open or it needs approval;
    ///   ReporterClaim (approval) once the window is over, but only for flagged or unconfirmed results.
    function vote(uint256 roundId, Choice choice) external nonReentrant {
        if (!isSigner[msg.sender]) revert NotAllowed();
        Case storage k = _cases[roundId];
        if (k.status == Status.Reported || k.status == Status.Attested) {
            bool inWindow = block.timestamp < k.windowEnd;
            bool approval = needsApproval(roundId);
            if (choice == Choice.Void) {
                if (!inWindow && !approval) revert TooLate();
            } else if (choice == Choice.ReporterClaim) {
                if (!approval) revert BadOutcome();
                if (inWindow) revert TooEarly();
            } else {
                revert BadOutcome();
            }
        } else if (k.status == Status.Challenged) {
            if (choice == Choice.None || (k.manual && choice == Choice.ChallengerClaim)) revert BadOutcome();
        } else {
            revert WrongStatus();
        }
        if (hasVoted[roundId][msg.sender]) revert NotAllowed();
        hasVoted[roundId][msg.sender] = true;
        k.votes[uint8(choice)] += 1;
        emit Voted(roundId, msg.sender, choice);

        if (k.votes[uint8(choice)] >= THRESHOLD) _resolve(roundId, k, choice);
    }

    function _resolve(uint256 roundId, Case storage k, Choice choice) private {
        if (k.status == Status.Challenged) openDisputes -= 1;
        k.status = Status.Resolved;
        uint8 outcome;
        bool voided;
        if (choice == Choice.ReporterClaim) {
            outcome = k.reporterClaim.outcome;
            _payUpheld(k);
            _recordClose(roundId, k.reporterClaim);
        } else if (choice == Choice.ChallengerClaim) {
            outcome = k.challengerClaim.outcome;
            _paySlashed(roundId, k);
            _recordClose(roundId, k.challengerClaim);
        } else {
            outcome = FLAT; // the pool treats FLAT as a full refund
            voided = true;
            _returnBonds(k);
            hasLast[pool.marketOf(roundId)] = false;
        }
        pool.finalize(roundId, outcome);
        emit Resolved(roundId, outcome, voided);
    }

    /// @dev Reporter and attester were upheld: bonds back, and a challenger's bond goes to the people who were right.
    function _payUpheld(Case storage k) private {
        if (k.manual) return;
        uint256 pot = k.challenger != address(0) ? k.bond : 0;
        if (k.attester != address(0)) {
            uint256 half = pot / 2;
            usdc.safeTransfer(k.reporter, k.bond + (pot - half));
            usdc.safeTransfer(k.attester, k.bond + half);
        } else {
            usdc.safeTransfer(k.reporter, k.bond + pot);
        }
    }

    /// @dev The challenger was right: they take every bond, and the reporters involved lose their place.
    function _paySlashed(uint256 roundId, Case storage k) private {
        uint256 total = k.bond; // the challenger's own
        total += k.bond;        // reporter
        isReporter[k.reporter] = false;
        emit ReporterSlashed(k.reporter, roundId);
        if (k.attester != address(0)) {
            total += k.bond;
            isReporter[k.attester] = false;
            emit ReporterSlashed(k.attester, roundId);
        }
        usdc.safeTransfer(k.challenger, total);
    }

    function _returnBonds(Case storage k) private {
        if (k.manual) return;
        usdc.safeTransfer(k.reporter, k.bond);
        if (k.attester != address(0)) usdc.safeTransfer(k.attester, k.bond);
        if (k.challenger != address(0)) usdc.safeTransfer(k.challenger, k.bond);
    }

    /// @dev Continuity memory: only a clean result with values becomes the next round's required start.
    function _recordClose(uint256 roundId, Claim memory c) private {
        bytes32 market = pool.marketOf(roundId);
        if (c.hasValues) {
            lastClose[market] = c.closeValue; // a flat close is still a real close
            hasLast[market] = true;
        } else {
            hasLast[market] = false;          // a result-only claim cannot anchor the next start
        }
    }

    /// @notice If the pool has already refunded or finalized without us (e.g. the 48 hour deadline
    ///         passed), return any bonds held for the round.
    function release(uint256 roundId) external nonReentrant {
        Case storage k = _cases[roundId];
        if (k.status == Status.None || k.status == Status.Resolved) revert WrongStatus();
        (uint8 state, , , , ) = pool.roundInfo(roundId);
        if (state == 0) revert TooEarly(); // still open
        if (k.status == Status.Challenged) openDisputes -= 1;
        k.status = Status.Resolved;
        _returnBonds(k);
        hasLast[pool.marketOf(roundId)] = false; // the real close is unknown until the next clean result
        emit BondsReleased(roundId);
    }

    function _requireOpenRound(uint256 roundId) private view {
        (uint8 state, , , , ) = pool.roundInfo(roundId);
        if (state != 0) revert WrongStatus();
    }
}
