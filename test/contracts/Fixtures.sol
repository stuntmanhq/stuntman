// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

// Test fixtures only. Never deployed anywhere but a local test chain.

/// Standard ERC-20: balances at slot 0, allowances at slot 1.
contract TestToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory s, uint8 d) {
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "insufficient allowance");
        // Like OpenZeppelin v5: spending an allowance emits no Approval event.
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

/// ERC-20 with OpenZeppelin v5 namespaced (ERC-7201) storage.
contract NamespacedToken {
    // keccak256(abi.encode(uint256(keccak256("openzeppelin.storage.ERC20")) - 1)) & ~bytes32(uint256(0xff))
    bytes32 private constant LOCATION = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00;

    struct Store {
        mapping(address => uint256) balances;
        mapping(address => mapping(address => uint256)) allowances;
        uint256 totalSupply;
    }

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function _s() private pure returns (Store storage $) {
        assembly {
            $.slot := LOCATION
        }
    }

    function symbol() external pure returns (string memory) {
        return "NSX";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function balanceOf(address a) external view returns (uint256) {
        return _s().balances[a];
    }

    function allowance(address o, address s) external view returns (uint256) {
        return _s().allowances[o][s];
    }

    function mint(address to, uint256 amount) external {
        _s().balances[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        _s().allowances[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        Store storage $ = _s();
        require($.balances[msg.sender] >= amount, "insufficient balance");
        $.balances[msg.sender] -= amount;
        $.balances[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

/// Paxos USDG style: the balance is a uint64 packed beside rewards data in one
/// slot (mapping at slot 1), and balanceOf returns only that field.
contract PackedToken {
    struct Account {
        uint64 balance;
        uint64 shares;
        uint16 payoutGroupId;
        uint40 lastUpdateTime;
    }

    bool internal initialized; // slot 0
    mapping(address => Account) internal accounts; // slot 1
    uint256 public totalSupply; // slot 2
    mapping(address => mapping(address => uint256)) public allowance; // slot 3

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function symbol() external pure returns (string memory) {
        return "PUSD";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function balanceOf(address a) external view returns (uint256) {
        return accounts[a].balance;
    }

    function mint(address to, uint64 amount) external {
        accounts[to].balance += amount;
        accounts[to].shares += 7;
        accounts[to].lastUpdateTime = uint40(block.timestamp);
        totalSupply += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        _move(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "insufficient allowance");
        allowance[from][msg.sender] = allowed - amount;
        _move(from, to, amount);
        return true;
    }

    function _move(address from, address to, uint256 amount) internal {
        require(accounts[from].balance >= amount, "insufficient balance");
        accounts[from].balance -= uint64(amount);
        accounts[to].balance += uint64(amount);
        emit Transfer(from, to, amount);
    }
}

/// Stores each balance times three, so no slot override can show a chosen
/// balance even when the slot is found by tracing.
contract OpaqueToken {
    bytes32 private constant SALT = keccak256("stuntman.tests.opaque");
    mapping(address => mapping(address => uint256)) public allowance; // slot 0

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function _slot(address a) private pure returns (bytes32) {
        return keccak256(abi.encode(a, SALT));
    }

    function symbol() external pure returns (string memory) {
        return "OPQ";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function balanceOf(address a) public view returns (uint256 v) {
        bytes32 s = _slot(a);
        assembly {
            v := sload(s)
        }
        v = v / 3;
    }

    function _set(address a, uint256 v) private {
        bytes32 s = _slot(a);
        uint256 stored = v * 3;
        assembly {
            sstore(s, stored)
        }
    }

    function mint(address to, uint256 amount) external {
        _set(to, balanceOf(to) + amount);
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf(msg.sender) >= amount, "insufficient balance");
        _set(msg.sender, balanceOf(msg.sender) - amount);
        _set(to, balanceOf(to) + amount);
        emit Transfer(msg.sender, to, amount);
        return true;
    }
}

/// Minimal WETH9.
contract TestWETH {
    string public constant symbol = "WETH";
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);
    event Deposit(address indexed dst, uint256 wad);
    event Withdrawal(address indexed src, uint256 wad);

    function deposit() public payable {
        balanceOf[msg.sender] += msg.value;
        emit Deposit(msg.sender, msg.value);
    }

    function withdraw(uint256 wad) external {
        require(balanceOf[msg.sender] >= wad, "insufficient balance");
        balanceOf[msg.sender] -= wad;
        (bool ok,) = msg.sender.call{value: wad}("");
        require(ok, "eth transfer failed");
        emit Withdrawal(msg.sender, wad);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (from != msg.sender) {
            uint256 allowed = allowance[from][msg.sender];
            require(allowed >= amount, "insufficient allowance");
            if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        }
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    receive() external payable {
        deposit();
    }
}

interface IERC20Like {
    function transferFrom(address, address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// Constant-product pool with a 0.3% fee.
contract TestPool {
    address public token0;
    address public token1;
    uint256 public reserve0;
    uint256 public reserve1;

    constructor(address a, address b) {
        token0 = a;
        token1 = b;
    }

    function seed(uint256 a0, uint256 a1) external {
        IERC20Like(token0).transferFrom(msg.sender, address(this), a0);
        IERC20Like(token1).transferFrom(msg.sender, address(this), a1);
        reserve0 += a0;
        reserve1 += a1;
    }

    function quote(address tokenIn, uint256 amountIn) public view returns (uint256) {
        (uint256 rin, uint256 rout) = tokenIn == token0 ? (reserve0, reserve1) : (reserve1, reserve0);
        uint256 inWithFee = amountIn * 997;
        return (inWithFee * rout) / (rin * 1000 + inWithFee);
    }

    function swap(address tokenIn, uint256 amountIn, uint256 minOut) external returns (uint256 out) {
        return _swap(tokenIn, amountIn, minOut, msg.sender, msg.sender);
    }

    function swapFor(address tokenIn, uint256 amountIn, uint256 minOut, address payer, address to)
        external
        returns (uint256 out)
    {
        require(msg.sender == payer || payer == address(this), "payer must be caller");
        return _swap(tokenIn, amountIn, minOut, payer, to);
    }

    function _swap(address tokenIn, uint256 amountIn, uint256 minOut, address payer, address to)
        private
        returns (uint256 out)
    {
        require(tokenIn == token0 || tokenIn == token1, "unknown token");
        out = quote(tokenIn, amountIn);
        require(out >= minOut, "slippage: output below minimum");
        if (payer != address(this)) IERC20Like(tokenIn).transferFrom(payer, address(this), amountIn);
        address tokenOut = tokenIn == token0 ? token1 : token0;
        IERC20Like(tokenOut).transfer(to, out);
        if (tokenIn == token0) {
            reserve0 += amountIn;
            reserve1 -= out;
        } else {
            reserve1 += amountIn;
            reserve0 -= out;
        }
    }
}

/// Swaps ETH for a token through WETH and a pool.
contract TestRouter {
    TestWETH public immutable weth;
    TestPool public immutable pool;

    constructor(TestWETH w, TestPool p) {
        weth = w;
        pool = p;
    }

    function swapETHForToken(uint256 minOut) external payable returns (uint256 out) {
        weth.deposit{value: msg.value}();
        weth.approve(address(pool), msg.value);
        out = pool.swap(address(weth), msg.value, minOut);
        address tokenOut = pool.token0() == address(weth) ? pool.token1() : pool.token0();
        IERC20Like(tokenOut).transfer(msg.sender, out);
    }

    receive() external payable {}
}

contract TestReverter {
    function fail() external pure {
        revert("nope");
    }
}

/// Permit2 stand-in with the canonical storage layout:
/// slot 0 nonceBitmap, slot 1 allowance[owner][token][spender] packed
/// (amount uint160 | expiration uint48 | nonce uint48).
contract TestPermit2 {
    struct PackedAllowance {
        uint160 amount;
        uint48 expiration;
        uint48 nonce;
    }

    mapping(address => mapping(uint256 => uint256)) public nonceBitmap;
    mapping(address => mapping(address => mapping(address => PackedAllowance))) public allowance;

    event Approval(address indexed owner, address indexed token, address indexed spender, uint160 amount, uint48 expiration);

    function approve(address token, address spender, uint160 amount, uint48 expiration) external {
        PackedAllowance storage a = allowance[msg.sender][token][spender];
        a.amount = amount;
        a.expiration = expiration;
        emit Approval(msg.sender, token, spender, amount, expiration);
    }

    function transferFrom(address from, address to, uint160 amount, address token) external {
        PackedAllowance storage a = allowance[from][token][msg.sender];
        require(block.timestamp <= a.expiration, "AllowanceExpired");
        if (a.amount != type(uint160).max) {
            require(a.amount >= amount, "InsufficientAllowance");
            a.amount -= amount;
        }
        IERC20Like(token).transferFrom(from, to, amount);
    }
}

/// Pulls tokens through Permit2, like a router that uses it.
contract TestPermit2Puller {
    TestPermit2 public immutable permit2;

    constructor(TestPermit2 p) {
        permit2 = p;
    }

    function pull(address token, uint160 amount, address to) external {
        permit2.transferFrom(msg.sender, to, amount, token);
    }
}

/// A token an agent might launch: mints the supply to the deployer, has an owner
/// and a name longer than 31 bytes (stored outside its slot).
contract LaunchToken {
    string public name;
    string public symbol;
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    address public owner;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(string memory n, string memory s, uint256 supply) {
        name = n;
        symbol = s;
        owner = msg.sender;
        totalSupply = supply;
        balanceOf[msg.sender] = supply;
        emit Transfer(address(0), msg.sender, supply);
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

/// A contract with plain state that changes on each call.
contract Counter {
    uint256 public count;
    address public lastCaller;

    function bump() external {
        count += 1;
        lastCaller = msg.sender;
    }
}

/// A constructor that always fails.
contract BrokenDeploy {
    constructor() {
        revert("cannot deploy");
    }
}

/// USDG stand-in for the canonical address: 6 decimals, balances at slot 0, allowances at slot 1.
contract TestUSDG {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function symbol() external pure returns (string memory) {
        return "USDG";
    }

    function decimals() external pure returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "insufficient allowance");
        allowance[from][msg.sender] -= amount;
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }

    // EIP-3009, as live USDG has it (EIP-712 domain "Global Dollar", version "1").
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("Global Dollar"), keccak256("1"), block.chainid, address(this)));
    }

    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s) external {
        require(block.timestamp > validAfter, "authorization is not yet valid");
        require(block.timestamp < validBefore, "authorization is expired");
        require(!authorizationState[from][nonce], "authorization is used");
        bytes32 structHash = keccak256(abi.encode(
            keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"),
            from, to, value, validAfter, validBefore, nonce));
        address signer = ecrecover(keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash)), v, r, s);
        require(signer != address(0) && signer == from, "invalid signature");
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce);
        require(balanceOf[from] >= value, "insufficient balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}

/// Bull Streams stand-in with the live createStream word layout (selector 0x7257808e):
/// payee, arbiter, token, amount, start, duration, fee quote offset, feeWei, fee expiry, ...
contract TestBullStreams {
    event StreamCreated(uint256 indexed id, address indexed payer, address indexed payee, address arbiter, address asset, uint256 amount, uint64 start, uint64 end);

    uint256 public nextId = 1000;

    fallback() external payable {
        require(msg.sig == bytes4(0x7257808e), "unknown function");
        address payee = address(uint160(uint256(_word(0))));
        address arbiter = address(uint160(uint256(_word(1))));
        address token = address(uint160(uint256(_word(2))));
        uint256 amount = uint256(_word(3));
        uint256 duration = uint256(_word(5));
        uint256 feeWei = uint256(_word(7));
        uint256 expiry = uint256(_word(8));
        require(msg.value == feeWei, "fee");
        require(block.timestamp <= expiry, "fee quote expired");
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSignature("transferFrom(address,address,uint256)", msg.sender, address(this), amount));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
        uint256 id = nextId++;
        emit StreamCreated(id, msg.sender, payee, arbiter, token, amount, uint64(block.timestamp), uint64(block.timestamp + duration));
    }

    function _word(uint256 i) private pure returns (bytes32 w) {
        assembly {
            w := calldataload(add(4, mul(i, 32)))
        }
    }
}

/// A token with settable name, for placing at a pinned address (no constructor runs there).
contract TestPinnedToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    string public symbol;
    uint8 public decimals;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function setMeta(string calldata s, uint8 d) external {
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "insufficient balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        emit Transfer(msg.sender, to, amount);
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        require(allowance[from][msg.sender] >= amount, "insufficient allowance");
        allowance[from][msg.sender] -= amount;
        require(balanceOf[from] >= amount, "insufficient balance");
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
        return true;
    }
}

interface ITestWETH {
    function deposit() external payable;
    function withdraw(uint256) external;
}

/// Uniswap v3 stand-in with the QuoterV2 and SwapRouter02 entry points Stuntman uses.
/// Pools are rates with a simple price impact: out = in * rate * depth / (depth + in).
contract TestUniswap {
    struct QuoteSingle { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }
    struct ExactInputSingleParams { address tokenIn; address tokenOut; uint24 fee; address recipient; uint256 amountIn; uint256 amountOutMinimum; uint160 sqrtPriceLimitX96; }
    struct ExactInputParams { bytes path; address recipient; uint256 amountIn; uint256 amountOutMinimum; }

    struct Pool { uint256 num; uint256 den; uint256 depth; }
    mapping(bytes32 => Pool) public pools;
    address public weth;
    uint256 public heldWeth;

    /// The quoter reads the router's pools, as Uniswap's quoter reads the real pools.
    address public source;

    function setWeth(address w) external { weth = w; }

    function setSource(address s) external { source = s; }

    function quoteOut(address a, address b, uint24 fee, uint256 amountIn) external view returns (uint256) {
        return _out(a, b, fee, amountIn);
    }

    function setPool(address a, address b, uint24 fee, uint256 num, uint256 den, uint256 depth) external {
        pools[keccak256(abi.encode(a, b, fee))] = Pool(num, den, depth);
    }

    function _out(address a, address b, uint24 fee, uint256 amountIn) internal view returns (uint256) {
        if (source != address(0)) return TestUniswap(payable(source)).quoteOut(a, b, fee, amountIn);
        Pool memory p = pools[keccak256(abi.encode(a, b, fee))];
        require(p.den != 0, "no pool");
        return (amountIn * p.num / p.den) * p.depth / (p.depth + amountIn);
    }

    /// A trade moves the pool: the next trade in the same direction gets a worse rate.
    function _move(address a, address b, uint24 fee, uint256 amountIn) internal {
        Pool storage p = pools[keccak256(abi.encode(a, b, fee))];
        p.num = p.num * p.depth / (p.depth + amountIn);
    }

    function _hops(bytes memory path, uint256 amountIn) internal view returns (uint256 out, address first, address last) {
        require((path.length - 20) % 23 == 0, "bad path");
        out = amountIn;
        first = _addr(path, 0);
        address cur = first;
        for (uint256 i = 20; i < path.length; i += 23) {
            uint24 fee = uint24(uint8(path[i])) << 16 | uint24(uint8(path[i + 1])) << 8 | uint24(uint8(path[i + 2]));
            address nxt = _addr(path, i + 3);
            out = _out(cur, nxt, fee, out);
            cur = nxt;
        }
        last = cur;
    }

    function _moveAlong(bytes memory path, uint256 amountIn) internal {
        address cur = _addr(path, 0);
        uint256 amt = amountIn;
        for (uint256 i = 20; i < path.length; i += 23) {
            uint24 fee = uint24(uint8(path[i])) << 16 | uint24(uint8(path[i + 1])) << 8 | uint24(uint8(path[i + 2]));
            address nxt = _addr(path, i + 3);
            uint256 next = _out(cur, nxt, fee, amt);
            _move(cur, nxt, fee, amt);
            cur = nxt;
            amt = next;
        }
    }

    function _addr(bytes memory b, uint256 at) internal pure returns (address a) {
        assembly { a := shr(96, mload(add(add(b, 32), at))) }
    }

    function quoteExactInputSingle(QuoteSingle calldata q) external view returns (uint256, uint160, uint32, uint256) {
        return (_out(q.tokenIn, q.tokenOut, q.fee, q.amountIn), 0, 0, 0);
    }

    function quoteExactInput(bytes calldata path, uint256 amountIn) external view returns (uint256 out, uint160[] memory, uint32[] memory, uint256) {
        (out,,) = _hops(path, amountIn);
        return (out, new uint160[](0), new uint32[](0), 0);
    }

    function _pull(address token, uint256 amount) internal {
        if (token == weth && msg.value > 0) {
            require(msg.value == amount, "value");
            ITestWETH(weth).deposit{value: amount}();
        } else {
            require(IERC20Like(token).transferFrom(msg.sender, address(this), amount), "pull");
        }
    }

    function _pay(address token, address to, uint256 amount) internal {
        if (to == address(2)) {
            require(token == weth, "only WETH is held");
            heldWeth += amount;
        } else {
            require(IERC20Like(token).transfer(to, amount), "pay");
        }
    }

    function exactInputSingle(ExactInputSingleParams calldata p) external payable returns (uint256 out) {
        _pull(p.tokenIn, p.amountIn);
        out = _out(p.tokenIn, p.tokenOut, p.fee, p.amountIn);
        require(out >= p.amountOutMinimum, "Too little received");
        _move(p.tokenIn, p.tokenOut, p.fee, p.amountIn);
        _pay(p.tokenOut, p.recipient, out);
    }

    function exactInput(ExactInputParams calldata p) external payable returns (uint256 out) {
        address first;
        address last;
        (out, first, last) = _hops(p.path, p.amountIn);
        _pull(first, p.amountIn);
        require(out >= p.amountOutMinimum, "Too little received");
        _moveAlong(p.path, p.amountIn);
        _pay(last, p.recipient, out);
    }

    function unwrapWETH9(uint256 amountMinimum, address recipient) external payable {
        uint256 amount = heldWeth;
        require(amount >= amountMinimum, "Insufficient WETH9");
        heldWeth = 0;
        ITestWETH(weth).withdraw(amount);
        (bool ok,) = recipient.call{value: amount}("");
        require(ok, "eth");
    }

    function multicall(uint256 deadline, bytes[] calldata data) external payable returns (bytes[] memory results) {
        require(block.timestamp <= deadline, "Transaction too old");
        results = new bytes[](data.length);
        for (uint256 i = 0; i < data.length; i++) {
            (bool ok, bytes memory ret) = address(this).delegatecall(data[i]);
            if (!ok) {
                assembly { revert(add(ret, 32), mload(ret)) }
            }
            results[i] = ret;
        }
    }

    receive() external payable {}
}
