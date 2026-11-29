//! Tab ledger (ENGINEERING_DEBT D-020).
//!
//! Holds the terms of each tab and accepts a voucher only when the agent's own account keys
//! signed it. The contract rebuilds the voucher text itself, from its stored terms and its own
//! address, so it enforces the limit and the order of vouchers whatever the facilitator does.
//!
//! The signed text and digest are those of `facilitator/src/voucher.ts` (format
//! `x402-tab-voucher/2`, docs/a3-voucher-format.md):
//!
//!   digest = sha256( agent address (32 bytes) || 8 zero bytes || text )
//!
//! which is the framing of `signMessage` in `@concordium/web-sdk` and the Concordium wallets.
//!
//! Delinquency (D-022) follows `facilitator/src/dunning.ts`: a tab has a due date and a grace
//! period. Only after both have passed, with debt still outstanding, may the owner record the agent
//! as delinquent. The contract checks the clock and the amounts itself, so a facilitator cannot
//! mark an agent early or for a debt the agent never signed. A delinquent tab takes no new vouchers.
//!
//! Agent identity (D-026, D-031): every tab names the agent's token id in the CIS-8004 Agent
//! Registry this ledger was created for, and the owner account whose identity backs the tab.
//! `openTab` calls the registry's `agentOf` itself and refuses unless the token is Active, its owner
//! is the stated owner, and the agent account is that owner or the token's agent wallet. So the
//! binding on the ledger is enforced by the chain, not just attested by the facilitator. The
//! contract stores token and owner, puts them in its events and keeps a per-agent record
//! (`viewAgent`), so any seller can look up an agent's delinquencies by its registry token id.
//!
//! Settlements are recorded by the owner. A contract cannot see account transfers, so the record
//! is the owner's attestation plus the transfer hash; it is bounded by the voucher total recorded
//! here, so the owner cannot claim more was paid than the agent signed for.
#![cfg_attr(target_arch = "wasm32", no_std)]
use concordium_std::*;

/// First line of the signed text. Must equal `VOUCHER_TAG` in `facilitator/src/voucher.ts`.
pub const VOUCHER_TAG: &str = "x402-tab-voucher/2";

/// 16 random bytes issued by the facilitator. Written as 32 lowercase hex chars in the text.
pub type TabId = [u8; 16];

/// One tab: one agent, one seller, one asset, one limit.
#[derive(Serialize, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Tab {
    /// Token id of the agent in the CIS-8004 registry named in the ledger's state.
    pub agent_token: u64,
    /// The account whose keys sign vouchers.
    pub agent: AccountAddress,
    /// The registry owner of the agent: the account whose identity credential backs the tab.
    pub owner: AccountAddress,
    /// The only account this debt can be settled to.
    pub pay_to: AccountAddress,
    /// Asset symbol, 1 to 16 letters or digits, e.g. "CCD".
    pub asset: String,
    /// Most the running total may reach, in atomic units.
    pub limit: u64,
    /// Highest accepted voucher number; 0 before the first.
    pub seq: u64,
    /// Running total owed, from the highest accepted voucher.
    pub cumulative_amount: u64,
    /// Unix seconds. Settlement falls due here; new credit stops.
    pub due_at: u64,
    /// Seconds after `due_at` the agent may still settle before it can be marked delinquent.
    pub grace_seconds: u64,
    /// Total recorded as settled. Never above `cumulative_amount`.
    pub settled_amount: u64,
    /// Set once by `markDelinquent`; the tab then takes no new vouchers.
    pub delinquent: Option<Delinquency>,
}

/// Same names as `DelinquencyKind` in `facilitator/src/dunning.ts`.
#[derive(Serialize, SchemaType, Clone, Copy, Debug, PartialEq, Eq)]
pub enum DelinquencyKind {
    /// The agent never contacted the facilitator during the grace period.
    Unreachable,
    /// The agent was seen during the grace period and still did not settle.
    Unresponsive,
}

#[derive(Serialize, SchemaType, Clone, Debug, PartialEq, Eq)]
pub struct Delinquency {
    pub kind: DelinquencyKind,
    /// Unix seconds, block time when recorded.
    pub at: u64,
    /// `cumulative_amount - settled_amount` when recorded.
    pub outstanding: u64,
}

/// What this ledger knows about one registry agent, across all its tabs. Keyed by token id.
#[derive(Serialize, SchemaType, Clone, Debug, PartialEq, Eq, Default)]
pub struct AgentRecord {
    /// Tabs opened for this agent on this ledger.
    pub tabs_opened: u64,
    /// Tabs marked delinquent.
    pub delinquencies: u64,
    /// Debt still unpaid on delinquent tabs: outstanding at delinquency, less settlements recorded after it.
    pub delinquent_outstanding: u64,
    /// The most recent delinquent tab, if any.
    pub last_delinquent_tab: Option<TabId>,
}

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    /// The facilitator account. Only it opens tabs.
    owner: AccountAddress,
    /// CAIP-2 id of the chain this instance is on, e.g. "ccd:4221332d34e1694168c2a0c0b3fd0f27".
    network: String,
    /// The CIS-8004 Agent Registry instance that token ids refer to.
    registry: ContractAddress,
    tabs: StateMap<TabId, Tab, S>,
    agents: StateMap<u64, AgentRecord, S>,
}

/// Returned by `viewLedger`: the instance's fixed settings.
#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub struct LedgerInfo {
    pub owner: AccountAddress,
    pub network: String,
    pub registry: ContractAddress,
}

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq, Reject)]
pub enum Error {
    /// Parameter bytes could not be read.
    #[from(ParseError)]
    ParseParams,
    /// Only the owner (facilitator) may do this.
    Unauthorized,
    /// Network id or asset symbol has a shape that is not allowed in the signed text.
    MalformedText,
    /// A tab with this id already exists on this ledger.
    TabExists,
    /// No tab with this id on this ledger.
    UnknownTab,
    /// The voucher's expiry is not after the block time.
    VoucherExpired,
    /// The voucher number is not above the highest accepted one.
    VoucherStale,
    /// The running total is below the one already accepted.
    AmountDecreased,
    /// The running total is above the tab's limit.
    TabExhausted,
    /// The agent account does not exist, or the signature names keys it does not have.
    WrongSigner,
    /// The signature does not match the agent account's keys for this exact text.
    InvalidSignature,
    /// An event could not be logged.
    Log,
    /// The tab is delinquent and takes no new vouchers.
    TabFrozen,
    /// Due date not in the future, or zero grace period.
    BadTerms,
    /// The settled total would exceed the voucher total recorded on this ledger.
    SettlementTooLarge,
    /// Due date plus grace period has not passed yet.
    GraceNotOver,
    /// Nothing is outstanding, so there is no debt to be delinquent on.
    NothingOutstanding,
    /// The tab is already marked delinquent.
    AlreadyDelinquent,
    /// The registry has no agent with this token id (D-031).
    AgentNotRegistered,
    /// The registry marks the agent Revoked.
    AgentRevoked,
    /// The owner in the request is not the token's owner in the registry.
    OwnerMismatch,
    /// The agent account is neither the token's owner nor its agent wallet.
    AgentNotBound,
    /// The registry could not be called, or answered in a shape this contract does not read.
    RegistryUnreadable,
}

impl From<LogError> for Error {
    fn from(_: LogError) -> Self { Error::Log }
}

#[derive(Serialize, SchemaType, Debug, PartialEq, Eq)]
pub enum Event {
    TabOpened { tab_id: TabId, agent_token: u64, agent: AccountAddress, owner: AccountAddress, pay_to: AccountAddress, limit: u64 },
    VoucherRecorded { tab_id: TabId, seq: u64, cumulative_amount: u64 },
    SettlementRecorded { tab_id: TabId, amount: u64, settled_amount: u64, tx_hash: [u8; 32] },
    AgentDelinquent { tab_id: TabId, agent_token: u64, agent: AccountAddress, owner: AccountAddress, kind: DelinquencyKind, outstanding: u64 },
}

/// Init parameter: the CAIP-2 network id and the CIS-8004 registry that token ids refer to.
#[derive(Serialize, SchemaType)]
pub struct InitParams {
    pub network: String,
    pub registry: ContractAddress,
}

#[derive(Serialize, SchemaType)]
pub struct OpenTabParams {
    pub tab_id: TabId,
    /// The agent's token id in the ledger's registry. Checked by the facilitator, not here.
    pub agent_token: u64,
    pub agent: AccountAddress,
    /// The registry owner of the agent token.
    pub owner: AccountAddress,
    pub pay_to: AccountAddress,
    pub asset: String,
    pub limit: u64,
    /// Unix seconds; must be after the block time.
    pub due_at: u64,
    /// Must be above zero.
    pub grace_seconds: u64,
}

#[derive(Serialize, SchemaType)]
pub struct RecordSettlementParams {
    pub tab_id: TabId,
    /// Amount the finalized transfer paid to `pay_to`, in atomic units.
    pub amount: u64,
    /// Hash of that transfer, so anyone can check it on the explorer.
    pub tx_hash: [u8; 32],
}

#[derive(Serialize, SchemaType)]
pub struct MarkDelinquentParams {
    pub tab_id: TabId,
    pub kind: DelinquencyKind,
}

#[derive(Serialize, SchemaType)]
pub struct RecordVoucherParams {
    pub tab_id: TabId,
    pub seq: u64,
    pub cumulative_amount: u64,
    /// Unix seconds.
    pub expiry: u64,
    /// The agent account's signatures: credential index -> key index -> signature.
    pub signatures: AccountSignatures,
}

/// "ccd:" followed by 32 lowercase hex chars.
fn network_ok(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36 && &b[..4] == b"ccd:" && b[4..].iter().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

/// 1 to 16 ASCII letters or digits. Keeps a newline, and so a forged field, out of the text.
fn asset_ok(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty() && b.len() <= 16 && b.iter().all(|c| c.is_ascii_alphanumeric())
}

fn now_seconds(ctx: &ReceiveContext) -> u64 { ctx.metadata().block_time().millis / 1000 }

// ---------- reading the registry (D-031) ----------
// Layout of `agentOf`'s return value, from the schema embedded in the testnet CIS-8004 module
// (read live 29 Nov 2026, facilitator/test/fixtures.registry-live.testnet.json):
//   Option<{ token_id: ByteList(u8 len), owner_account, agent_uri: Option<String>,
//            metadata_hash: Option<[u8; 32]>, external_reference: Option<ExternalReference>,
//            agent_wallet: Option<AccountAddress>, status: Active | Revoked, ... }>
// Only the prefix up to `status` is read; later fields are ignored.

/// A CIS-2 token id as the registry serializes it: u8 length, then the bytes.
struct TokenIdBytes;
impl Deserial for TokenIdBytes {
    fn deserial<R: Read>(source: &mut R) -> ParseResult<Self> {
        let len: u8 = source.get()?;
        for _ in 0..len {
            let _: u8 = source.get()?;
        }
        Ok(TokenIdBytes)
    }
}

#[derive(Deserial)]
#[allow(dead_code)]
struct Cis8Ref {
    namespace: String,
    key_type: String,
    public_key: Vec<u8>,
}

#[derive(Deserial)]
#[allow(dead_code)]
enum ExternalKind {
    Cis8(Cis8Ref),
}

#[derive(Deserial)]
#[allow(dead_code)]
struct ExternalReference {
    contract_address: ContractAddress,
    kind: ExternalKind,
}

#[derive(Deserial, PartialEq, Eq, Debug, Clone, Copy)]
pub enum AgentStatus {
    Active,
    Revoked,
}

#[derive(Deserial)]
#[allow(dead_code)]
struct AgentViewPrefix {
    token_id: TokenIdBytes,
    owner_account: AccountAddress,
    agent_uri: Option<String>,
    metadata_hash: Option<[u8; 32]>,
    external_reference: Option<ExternalReference>,
    agent_wallet: Option<AccountAddress>,
    status: AgentStatus,
}

/// What `openTab` needs from the registry's answer.
#[derive(Debug, PartialEq, Eq, Clone)]
pub struct AgentFacts {
    pub owner: AccountAddress,
    pub agent_wallet: Option<AccountAddress>,
    pub status: AgentStatus,
}

/// Parse `agentOf`'s return bytes. `None` means the registry has no such agent.
pub fn parse_agent_of<R: Read>(source: &mut R) -> Result<Option<AgentFacts>, Error> {
    let tag: u8 = source.get().map_err(|_| Error::RegistryUnreadable)?;
    match tag {
        0 => Ok(None),
        1 => {
            let v: AgentViewPrefix = source.get().map_err(|_| Error::RegistryUnreadable)?;
            Ok(Some(AgentFacts { owner: v.owner_account, agent_wallet: v.agent_wallet, status: v.status }))
        }
        _ => Err(Error::RegistryUnreadable),
    }
}

/// The CIS-2 token id parameter of `agentOf` for a TokenIdU64: u8 length 8, then the u64 little-endian.
struct TokenParam(u64);
impl Serial for TokenParam {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> {
        8u8.serial(out)?;
        out.write_all(&self.0.to_le_bytes())
    }
}

/// The registry's checks for a tab: the token exists and is Active, its owner is `owner`, and
/// `agent` is that owner or the token's agent wallet.
fn check_registry(host: &Host<State>, token: u64, agent: AccountAddress, owner: AccountAddress) -> Result<(), Error> {
    let registry = host.state().registry;
    let answer = host
        .invoke_contract_read_only(&registry, &TokenParam(token), EntrypointName::new_unchecked("agentOf"), Amount::zero())
        .map_err(|_| Error::RegistryUnreadable)?;
    let mut rv = answer.ok_or(Error::RegistryUnreadable)?;
    let facts = parse_agent_of(&mut rv)?.ok_or(Error::AgentNotRegistered)?;
    ensure!(facts.status == AgentStatus::Active, Error::AgentRevoked);
    ensure!(facts.owner == owner, Error::OwnerMismatch);
    ensure!(agent == facts.owner || facts.agent_wallet == Some(agent), Error::AgentNotBound);
    Ok(())
}

fn push_decimal(out: &mut Vec<u8>, mut n: u64) {
    let mut digits = [0u8; 20];
    let mut i = digits.len();
    loop {
        i -= 1;
        digits[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    out.extend_from_slice(&digits[i..]);
}

fn push_hex(out: &mut Vec<u8>, bytes: &[u8]) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    for b in bytes {
        out.push(HEX[(b >> 4) as usize]);
        out.push(HEX[(b & 15) as usize]);
    }
}

/// The base58check spelling of an account address: version byte 1, the 32 address bytes, and
/// the first 4 bytes of sha256(sha256(of those 33 bytes)).
fn push_base58check(out: &mut Vec<u8>, address: &AccountAddress, crypto: &impl HasCryptoPrimitives) {
    const ALPHABET: &[u8; 58] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut payload = [0u8; 37];
    payload[0] = 1;
    payload[1..33].copy_from_slice(&address.0);
    let check = crypto.hash_sha2_256(&crypto.hash_sha2_256(&payload[..33]).0).0;
    payload[33..].copy_from_slice(&check[..4]);

    // Base conversion, least significant digit first. 37 bytes need at most 51 digits.
    let mut digits = [0u8; 51];
    let mut len = 0usize;
    for byte in payload {
        let mut carry = byte as u32;
        for d in digits[..len].iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits[len] = (carry % 58) as u8;
            len += 1;
            carry /= 58;
        }
    }
    for _ in payload.iter().take_while(|b| **b == 0) {
        out.push(ALPHABET[0]);
    }
    for d in digits[..len].iter().rev() {
        out.push(ALPHABET[*d as usize]);
    }
}

/// The exact text the agent signed. Same lines, in the same order, as `voucherMessage` in
/// `facilitator/src/voucher.ts`.
#[allow(clippy::too_many_arguments)]
fn voucher_text(
    network: &str,
    ledger: ContractAddress,
    tab_id: &TabId,
    tab: &Tab,
    seq: u64,
    cumulative_amount: u64,
    expiry: u64,
    crypto: &impl HasCryptoPrimitives,
) -> Vec<u8> {
    let mut t = Vec::with_capacity(320);
    t.extend_from_slice(VOUCHER_TAG.as_bytes());
    t.extend_from_slice(b"\nnetwork:");
    t.extend_from_slice(network.as_bytes());
    t.extend_from_slice(b"\nledger:");
    push_decimal(&mut t, ledger.index);
    t.push(b',');
    push_decimal(&mut t, ledger.subindex);
    t.extend_from_slice(b"\ntab:");
    push_hex(&mut t, tab_id);
    t.extend_from_slice(b"\nagent:");
    push_base58check(&mut t, &tab.agent, crypto);
    t.extend_from_slice(b"\npayTo:");
    push_base58check(&mut t, &tab.pay_to, crypto);
    t.extend_from_slice(b"\nasset:");
    t.extend_from_slice(tab.asset.as_bytes());
    t.extend_from_slice(b"\nseq:");
    push_decimal(&mut t, seq);
    t.extend_from_slice(b"\ncumulativeAmount:");
    push_decimal(&mut t, cumulative_amount);
    t.extend_from_slice(b"\nexpiry:");
    push_decimal(&mut t, expiry);
    t
}

/// The account that created the instance becomes the owner (the facilitator). `event = "Event"` puts
/// the event schema in the module, so explorers decode `TabOpened` and `AgentDelinquent` (genchi
/// 27 Nov: on 0.1.0 CCDScan showed every event as undecodable bytes).
#[init(contract = "tab_ledger", parameter = "InitParams", error = "Error", event = "Event")]
fn init(ctx: &InitContext, state_builder: &mut StateBuilder) -> Result<State, Error> {
    let params: InitParams = ctx.parameter_cursor().get()?;
    ensure!(network_ok(&params.network), Error::MalformedText);
    Ok(State {
        owner: ctx.init_origin(),
        network: params.network,
        registry: params.registry,
        tabs: state_builder.new_map(),
        agents: state_builder.new_map(),
    })
}

/// Open a tab. Owner only. A second tab with the same id is refused, so a tab id names one tab
/// per ledger without anyone having to trust how ids are issued.
#[receive(
    contract = "tab_ledger",
    name = "openTab",
    parameter = "OpenTabParams",
    error = "Error",
    mutable,
    enable_logger
)]
fn open_tab(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> Result<(), Error> {
    ensure!(ctx.sender().matches_account(&host.state().owner), Error::Unauthorized);
    let p: OpenTabParams = ctx.parameter_cursor().get()?;
    ensure!(asset_ok(&p.asset), Error::MalformedText);
    ensure!(p.due_at > now_seconds(ctx) && p.grace_seconds > 0, Error::BadTerms);
    ensure!(host.state().tabs.get(&p.tab_id).is_none(), Error::TabExists);
    check_registry(host, p.agent_token, p.agent, p.owner)?;
    let tab = Tab {
        agent_token: p.agent_token,
        agent: p.agent,
        owner: p.owner,
        pay_to: p.pay_to,
        asset: p.asset,
        limit: p.limit,
        seq: 0,
        cumulative_amount: 0,
        due_at: p.due_at,
        grace_seconds: p.grace_seconds,
        settled_amount: 0,
        delinquent: None,
    };
    let _ = host.state_mut().tabs.insert(p.tab_id, tab);
    host.state_mut().agents.entry(p.agent_token).or_insert_with(AgentRecord::default).modify(|r| r.tabs_opened += 1);
    logger.log(&Event::TabOpened {
        tab_id: p.tab_id,
        agent_token: p.agent_token,
        agent: p.agent,
        owner: p.owner,
        pay_to: p.pay_to,
        limit: p.limit,
    })?;
    Ok(())
}

/// Record a voucher. Anyone may send it: the agent's signature is the authority, not the sender.
/// Checks run cheapest first and the signature last, as in the facilitator.
#[receive(
    contract = "tab_ledger",
    name = "recordVoucher",
    parameter = "RecordVoucherParams",
    error = "Error",
    mutable,
    enable_logger,
    crypto_primitives
)]
fn record_voucher(
    ctx: &ReceiveContext,
    host: &mut Host<State>,
    logger: &mut Logger,
    crypto: &impl HasCryptoPrimitives,
) -> Result<(), Error> {
    let p: RecordVoucherParams = ctx.parameter_cursor().get()?;
    let tab = host.state().tabs.get(&p.tab_id).ok_or(Error::UnknownTab)?.clone();

    ensure!(tab.delinquent.is_none(), Error::TabFrozen);
    ensure!(p.expiry > now_seconds(ctx), Error::VoucherExpired);
    ensure!(p.seq > tab.seq, Error::VoucherStale);
    ensure!(p.cumulative_amount >= tab.cumulative_amount, Error::AmountDecreased);
    ensure!(p.cumulative_amount <= tab.limit, Error::TabExhausted);

    let text = voucher_text(
        &host.state().network,
        ctx.self_address(),
        &p.tab_id,
        &tab,
        p.seq,
        p.cumulative_amount,
        p.expiry,
        crypto,
    );
    let mut framed = Vec::with_capacity(40 + text.len());
    framed.extend_from_slice(&tab.agent.0);
    framed.extend_from_slice(&[0u8; 8]);
    framed.extend_from_slice(&text);
    let digest = crypto.hash_sha2_256(&framed).0;

    let valid = host
        .check_account_signature(tab.agent, &p.signatures, &digest)
        .map_err(|_| Error::WrongSigner)?;
    ensure!(valid, Error::InvalidSignature);

    if let Some(mut stored) = host.state_mut().tabs.get_mut(&p.tab_id) {
        stored.seq = p.seq;
        stored.cumulative_amount = p.cumulative_amount;
    }
    logger.log(&Event::VoucherRecorded { tab_id: p.tab_id, seq: p.seq, cumulative_amount: p.cumulative_amount })?;
    Ok(())
}

/// Record a finalized settlement transfer. Owner only. Allowed after delinquency too, so a late
/// payment still reduces the debt; the delinquency record stays.
#[receive(
    contract = "tab_ledger",
    name = "recordSettlement",
    parameter = "RecordSettlementParams",
    error = "Error",
    mutable,
    enable_logger
)]
fn record_settlement(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> Result<(), Error> {
    ensure!(ctx.sender().matches_account(&host.state().owner), Error::Unauthorized);
    let p: RecordSettlementParams = ctx.parameter_cursor().get()?;
    let mut tab = host.state_mut().tabs.get_mut(&p.tab_id).ok_or(Error::UnknownTab)?;
    let settled = tab.settled_amount.checked_add(p.amount).ok_or(Error::SettlementTooLarge)?;
    ensure!(p.amount > 0 && settled <= tab.cumulative_amount, Error::SettlementTooLarge);
    tab.settled_amount = settled;
    let late = tab.delinquent.is_some().then_some(tab.agent_token);
    drop(tab);
    // A payment after delinquency reduces the agent's unpaid delinquent debt; the record of the delinquency stays.
    if let Some(token) = late {
        if let Some(mut r) = host.state_mut().agents.get_mut(&token) {
            r.delinquent_outstanding = r.delinquent_outstanding.saturating_sub(p.amount);
        }
    }
    logger.log(&Event::SettlementRecorded { tab_id: p.tab_id, amount: p.amount, settled_amount: settled, tx_hash: p.tx_hash })?;
    Ok(())
}

/// Record the agent as delinquent. Owner only, and only once the due date and the grace period
/// have both passed with debt outstanding. Freezes the tab.
#[receive(
    contract = "tab_ledger",
    name = "markDelinquent",
    parameter = "MarkDelinquentParams",
    error = "Error",
    mutable,
    enable_logger
)]
fn mark_delinquent(ctx: &ReceiveContext, host: &mut Host<State>, logger: &mut Logger) -> Result<(), Error> {
    ensure!(ctx.sender().matches_account(&host.state().owner), Error::Unauthorized);
    let p: MarkDelinquentParams = ctx.parameter_cursor().get()?;
    let now = now_seconds(ctx);
    let mut tab = host.state_mut().tabs.get_mut(&p.tab_id).ok_or(Error::UnknownTab)?;
    ensure!(tab.delinquent.is_none(), Error::AlreadyDelinquent);
    ensure!(now >= tab.due_at.saturating_add(tab.grace_seconds), Error::GraceNotOver);
    let outstanding = tab.cumulative_amount - tab.settled_amount;
    ensure!(outstanding > 0, Error::NothingOutstanding);
    tab.delinquent = Some(Delinquency { kind: p.kind, at: now, outstanding });
    let (agent_token, agent, owner) = (tab.agent_token, tab.agent, tab.owner);
    drop(tab);
    host.state_mut().agents.entry(agent_token).or_insert_with(AgentRecord::default).modify(|r| {
        r.delinquencies += 1;
        r.delinquent_outstanding = r.delinquent_outstanding.saturating_add(outstanding);
        r.last_delinquent_tab = Some(p.tab_id);
    });
    logger.log(&Event::AgentDelinquent { tab_id: p.tab_id, agent_token, agent, owner, kind: p.kind, outstanding })?;
    Ok(())
}

/// Read one tab. Returns `None` if the id is unknown.
#[receive(contract = "tab_ledger", name = "viewTab", parameter = "TabId", return_value = "Option<Tab>", error = "Error")]
fn view_tab(ctx: &ReceiveContext, host: &Host<State>) -> Result<Option<Tab>, Error> {
    let tab_id: TabId = ctx.parameter_cursor().get()?;
    Ok(host.state().tabs.get(&tab_id).map(|t| t.clone()))
}

/// Read what this ledger knows about one registry agent. Returns `None` if no tab was ever opened for it.
#[receive(contract = "tab_ledger", name = "viewAgent", parameter = "u64", return_value = "Option<AgentRecord>", error = "Error")]
fn view_agent(ctx: &ReceiveContext, host: &Host<State>) -> Result<Option<AgentRecord>, Error> {
    let token: u64 = ctx.parameter_cursor().get()?;
    Ok(host.state().agents.get(&token).map(|r| r.clone()))
}

/// Read the instance's owner, network and registry. The facilitator checks these at startup.
#[receive(contract = "tab_ledger", name = "viewLedger", return_value = "LedgerInfo", error = "Error")]
fn view_ledger(_ctx: &ReceiveContext, host: &Host<State>) -> Result<LedgerInfo, Error> {
    let s = host.state();
    Ok(LedgerInfo { owner: s.owner, network: s.network.clone(), registry: s.registry })
}
