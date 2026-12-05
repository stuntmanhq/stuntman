// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title StuntmanCredits
/// @notice Prepaid credit for witnessed practice. An agent's account is topped
/// up with the Stuntman token. Each day the operator settles: it records the
/// root of every take witnessed since the last settlement, charges each
/// account for its takes, burns part of the charge and sends the rest to the
/// treasury. Unspent credit can be withdrawn after a delay, so it can't be
/// pulled out from under takes that are already witnessed but not yet settled.
contract StuntmanCredits {
    address public constant BURN = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant WITHDRAW_DELAY = 2 days;
    uint16 public constant MAX_BPS = 10_000;

    address public immutable token;
    address public owner;
    address public operator;
    address public treasury;
    /// Share of every charge that is burned, in basis points.
    uint16 public burnBps;

    mapping(address => uint256) public credits;
    mapping(address => uint256) public withdrawAmount;
    mapping(address => uint256) public withdrawAt;

    uint256 public settlements;
    uint256 public totalTakes;
    uint256 public totalCharged;
    uint256 public totalBurned;
    uint256 public totalToTreasury;
    bytes32 public lastRoot;

    event Deposited(address indexed account, address indexed from, uint256 amount);
    event WithdrawRequested(address indexed account, uint256 amount, uint256 availableAt);
    event Withdrawn(address indexed account, uint256 amount);
    event Charged(uint256 indexed settlement, address indexed account, uint256 amount);
    event Settled(uint256 indexed settlement, bytes32 root, uint256 takes, uint256 charged, uint256 burned, uint256 toTreasury);
    event OwnerChanged(address owner);
    event OperatorChanged(address operator);
    event TreasuryChanged(address treasury);
    event BurnShareChanged(uint16 burnBps);

    error NotOwner();
    error NotOperator();
    error ZeroAddress();
    error BadShare();
    error NothingToWithdraw();
    error TooEarly(uint256 availableAt);
    error LengthMismatch();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// The owner is named explicitly, so the contract can be deployed through a
    /// deployer contract (some mobile wallets can't send a plain deployment).
    constructor(address token_, address owner_, address treasury_, address operator_, uint16 burnBps_) {
        if (token_ == address(0) || owner_ == address(0) || treasury_ == address(0) || operator_ == address(0)) revert ZeroAddress();
        if (burnBps_ > MAX_BPS) revert BadShare();
        token = token_;
        owner = owner_;
        treasury = treasury_;
        operator = operator_;
        burnBps = burnBps_;
        emit OwnerChanged(owner_);
        emit OperatorChanged(operator_);
        emit TreasuryChanged(treasury_);
        emit BurnShareChanged(burnBps_);
    }

    // ---------- agents ----------

    /// @notice Add credit for `account`. Anyone may top up any account.
    /// Counts what actually arrived, so taxed tokens are credited correctly.
    function deposit(address account, uint256 amount) external {
        if (account == address(0)) revert ZeroAddress();
        uint256 before = _balance();
        _call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        uint256 received = _balance() - before;
        credits[account] += received;
        emit Deposited(account, msg.sender, received);
    }

    /// @notice Start a withdrawal of unspent credit. Replaces any earlier request.
    function requestWithdraw(uint256 amount) external {
        if (amount == 0) revert NothingToWithdraw();
        uint256 at = block.timestamp + WITHDRAW_DELAY;
        withdrawAmount[msg.sender] = amount;
        withdrawAt[msg.sender] = at;
        emit WithdrawRequested(msg.sender, amount, at);
    }

    /// @notice Finish a withdrawal once the delay has passed. Pays what is left
    /// of the requested amount after any settlements in between.
    function withdraw() external {
        uint256 requested = withdrawAmount[msg.sender];
        if (requested == 0) revert NothingToWithdraw();
        uint256 at = withdrawAt[msg.sender];
        if (block.timestamp < at) revert TooEarly(at);
        uint256 available = credits[msg.sender];
        uint256 amount = requested < available ? requested : available;
        withdrawAmount[msg.sender] = 0;
        withdrawAt[msg.sender] = 0;
        if (amount == 0) revert NothingToWithdraw();
        credits[msg.sender] = available - amount;
        _call(abi.encodeWithSelector(0xa9059cbb, msg.sender, amount)); // transfer
        emit Withdrawn(msg.sender, amount);
    }

    // ---------- operator ----------

    /// @notice Record the root of the takes witnessed since the last settlement
    /// and charge each account. A charge never exceeds the account's credit.
    function settle(bytes32 root, uint256 takes, address[] calldata accounts, uint256[] calldata amounts) external {
        if (msg.sender != operator) revert NotOperator();
        if (accounts.length != amounts.length) revert LengthMismatch();
        uint256 id = ++settlements;
        uint256 charged;
        for (uint256 i = 0; i < accounts.length; i++) {
            uint256 have = credits[accounts[i]];
            uint256 amount = amounts[i] < have ? amounts[i] : have;
            if (amount == 0) continue;
            credits[accounts[i]] = have - amount;
            charged += amount;
            emit Charged(id, accounts[i], amount);
        }
        uint256 burned = (charged * burnBps) / MAX_BPS;
        uint256 toTreasury = charged - burned;
        if (burned > 0) _call(abi.encodeWithSelector(0xa9059cbb, BURN, burned));
        if (toTreasury > 0) _call(abi.encodeWithSelector(0xa9059cbb, treasury, toTreasury));
        lastRoot = root;
        totalTakes += takes;
        totalCharged += charged;
        totalBurned += burned;
        totalToTreasury += toTreasury;
        emit Settled(id, root, takes, charged, burned, toTreasury);
    }

    // ---------- owner ----------

    function setOperator(address operator_) external onlyOwner {
        if (operator_ == address(0)) revert ZeroAddress();
        operator = operator_;
        emit OperatorChanged(operator_);
    }

    function setTreasury(address treasury_) external onlyOwner {
        if (treasury_ == address(0)) revert ZeroAddress();
        treasury = treasury_;
        emit TreasuryChanged(treasury_);
    }

    function setBurnShare(uint16 burnBps_) external onlyOwner {
        if (burnBps_ > MAX_BPS) revert BadShare();
        burnBps = burnBps_;
        emit BurnShareChanged(burnBps_);
    }

    function transferOwnership(address owner_) external onlyOwner {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnerChanged(owner_);
    }

    // ---------- internal ----------

    function _balance() private view returns (uint256 b) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || ret.length < 32) revert TransferFailed();
        b = abi.decode(ret, (uint256));
    }

    /// Calls the token and accepts both standard and no-return-value tokens.
    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length > 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}
