//! Contract tests for `tab_ledger` (ENGINEERING_DEBT D-020).
//!
//! The vouchers come from `facilitator/test/fixtures.voucher.testnet.json`. They were signed by
//! `@concordium/web-sdk` with the real testnet agent account key, and the facilitator's live test
//! checks the same vouchers against the keys read from testnet. Here the contract has to accept
//! them from nothing but its stored terms, its own address and the numbers in the parameter.
//!
//! Run with `cargo concordium test --out concordium-out/module.wasm.v1`.
use concordium_smart_contract_testing::*;
use concordium_std::{AccountSignatures, CredentialSignatures, Signature, SignatureEd25519};
use std::collections::BTreeMap;
use tab_ledger::{
    AgentRecord, DelinquencyKind, Error, Event, InitParams, LedgerInfo, MarkDelinquentParams, OpenTabParams, RecordSettlementParams,
    RecordVoucherParams, Tab, TabId,
};

const OWNER: AccountAddress = AccountAddress([1u8; 32]);
const STRANGER: AccountAddress = AccountAddress([2u8; 32]);
/// The registry owner of the agent token (the identity behind the tab). It never signs here.
const AGENT_OWNER: AccountAddress = AccountAddress([3u8; 32]);
/// A stand-in CIS-8004 registry address and the agent's token id in it (D-026).
const REGISTRY: ContractAddress = ContractAddress { index: 12802, subindex: 0 };
const TOKEN: u64 = 42;
const ENERGY: Energy = Energy { energy: 20_000 };
const LIMIT: u64 = 5_000;
/// Tabs in these tests fall due an hour after they open, with ten minutes' grace.
const DUE_IN: u64 = 3_600;
const GRACE: u64 = 600;

struct FixtureVoucher {
    seq: u64,
    cumulative_amount: u64,
    expiry: u64,
    signature: [u8; 64],
}

struct Fixture {
    network: String,
    agent: AccountAddress,
    pay_to: AccountAddress,
    asset: String,
    tab_id: TabId,
    verify_key: [u8; 32],
    /// seq 1, running total 1000.
    first: FixtureVoucher,
    /// seq 2, running total 2500.
    second: FixtureVoucher,
}

fn hex<const N: usize>(s: &str) -> [u8; N] {
    assert_eq!(s.len(), 2 * N, "hex length");
    let mut out = [0u8; N];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(&s[2 * i..2 * i + 2], 16).expect("hex digit");
    }
    out
}

fn fixture() -> Fixture {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../facilitator/test/fixtures.voucher.testnet.json");
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).expect("fixture file")).expect("fixture json");
    let s = |v: &serde_json::Value| v.as_str().expect("string").to_string();
    let voucher = |w: &serde_json::Value| FixtureVoucher {
        seq: w["voucher"]["seq"].as_u64().expect("seq"),
        cumulative_amount: s(&w["voucher"]["cumulativeAmount"]).parse().expect("amount"),
        expiry: w["voucher"]["expiry"].as_u64().expect("expiry"),
        signature: hex(&s(&w["signature"]["0"]["0"])),
    };
    let v = &j["voucher"];
    // The fixture is signed for the second instance on the test chain.
    assert_eq!(s(&v["ledger"]), "1,0");
    Fixture {
        network: s(&v["network"]),
        agent: s(&v["agent"]).parse().expect("agent address"),
        pay_to: s(&v["payTo"]).parse().expect("payTo address"),
        asset: s(&v["asset"]),
        tab_id: hex(&s(&v["tabId"])),
        verify_key: hex(&s(&j["agentVerifyKey"])),
        first: voucher(&j),
        second: voucher(&j["next"]),
    }
}

/// A chain with the owner, a stranger, the agent account holding the real agent public key, and
/// two ledger instances: `0,0` and `1,0`.
fn setup_at(fx: &Fixture, block_time_ms: u64) -> (Chain, ContractAddress, ContractAddress) {
    let mut chain = Chain::new_with_time(Timestamp::from_timestamp_millis(block_time_ms));
    let balance = AccountBalance::new(Amount::from_ccd(1000), Amount::zero(), Amount::zero()).expect("balance");
    chain.create_account(Account::new(OWNER, Amount::from_ccd(1000)));
    chain.create_account(Account::new(STRANGER, Amount::from_ccd(1000)));
    let key = ed25519::PublicKey::from_bytes(&fx.verify_key).expect("agent public key");
    chain.create_account(Account::new_with_keys(fx.agent, balance, AccountAccessStructure::singleton(key)));

    let module = module_load_output().expect("module built by `cargo concordium test`");
    let deployed = chain.module_deploy_v1(Signer::with_one_key(), OWNER, module).expect("deploy");
    let mut init = || {
        chain
            .contract_init(Signer::with_one_key(), OWNER, ENERGY, InitContractPayload {
                amount: Amount::zero(),
                mod_ref: deployed.module_reference,
                init_name: OwnedContractName::new_unchecked("init_tab_ledger".into()),
                param: OwnedParameter::from_serial(&InitParams { network: fx.network.clone(), registry: REGISTRY }).expect("param"),
            })
            .expect("init")
            .contract_address
    };
    let (zero, one) = (init(), init());
    assert_eq!((zero, one), (ContractAddress::new(0, 0), ContractAddress::new(1, 0)));
    (chain, zero, one)
}

fn setup(fx: &Fixture) -> (Chain, ContractAddress, ContractAddress) { setup_at(fx, 1_800_000_000_000) }

fn update<P: concordium_std::Serial>(
    chain: &mut Chain,
    sender: AccountAddress,
    ledger: ContractAddress,
    entrypoint: &str,
    param: &P,
) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    chain.contract_update(Signer::with_one_key(), sender, Address::Account(sender), ENERGY, UpdateContractPayload {
        amount: Amount::zero(),
        address: ledger,
        receive_name: OwnedReceiveName::new_unchecked(format!("tab_ledger.{entrypoint}")),
        message: OwnedParameter::from_serial(param).expect("param"),
    })
}

fn now_s(chain: &Chain) -> u64 { chain.block_time().timestamp_millis() / 1000 }

fn terms(chain: &Chain, fx: &Fixture, agent: AccountAddress, limit: u64) -> OpenTabParams {
    OpenTabParams { tab_id: fx.tab_id, agent_token: TOKEN, agent, owner: AGENT_OWNER, pay_to: fx.pay_to, asset: fx.asset.clone(), limit, due_at: now_s(chain) + DUE_IN, grace_seconds: GRACE }
}

fn open(chain: &mut Chain, sender: AccountAddress, ledger: ContractAddress, fx: &Fixture, agent: AccountAddress, limit: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    let t = terms(chain, fx, agent, limit);
    update(chain, sender, ledger, "openTab", &t)
}

fn settle(chain: &mut Chain, sender: AccountAddress, ledger: ContractAddress, fx: &Fixture, amount: u64) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    update(chain, sender, ledger, "recordSettlement", &RecordSettlementParams { tab_id: fx.tab_id, amount, tx_hash: [7u8; 32] })
}

fn mark(chain: &mut Chain, sender: AccountAddress, ledger: ContractAddress, fx: &Fixture, kind: DelinquencyKind) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    update(chain, sender, ledger, "markDelinquent", &MarkDelinquentParams { tab_id: fx.tab_id, kind })
}

fn advance(chain: &mut Chain, seconds: u64) { chain.tick_block_time(Duration::from_seconds(seconds)).expect("time") }

fn params(fx: &Fixture, v: &FixtureVoucher) -> RecordVoucherParams {
    let key_sigs = BTreeMap::from([(0u8, Signature::Ed25519(SignatureEd25519(v.signature)))]);
    RecordVoucherParams {
        tab_id: fx.tab_id,
        seq: v.seq,
        cumulative_amount: v.cumulative_amount,
        expiry: v.expiry,
        signatures: AccountSignatures { sigs: BTreeMap::from([(0u8, CredentialSignatures { sigs: key_sigs })]) },
    }
}

/// Anyone may deliver a voucher, so the stranger sends them all.
fn record(chain: &mut Chain, ledger: ContractAddress, p: &RecordVoucherParams) -> Result<ContractInvokeSuccess, ContractInvokeError> {
    update(chain, STRANGER, ledger, "recordVoucher", p)
}

fn refused(r: Result<ContractInvokeSuccess, ContractInvokeError>) -> Error {
    r.expect_err("should be refused").parse_return_value::<Error>().expect("contract error value")
}

fn view(chain: &Chain, ledger: ContractAddress, fx: &Fixture) -> Option<Tab> {
    chain
        .contract_invoke(OWNER, Address::Account(OWNER), ENERGY, UpdateContractPayload {
            amount: Amount::zero(),
            address: ledger,
            receive_name: OwnedReceiveName::new_unchecked("tab_ledger.viewTab".into()),
            message: OwnedParameter::from_serial(&fx.tab_id).expect("param"),
        })
        .expect("view")
        .parse_return_value()
        .expect("tab")
}

fn invoke<P: concordium_std::Serial, R: concordium_std::Deserial>(chain: &Chain, ledger: ContractAddress, entrypoint: &str, param: &P) -> R {
    chain
        .contract_invoke(OWNER, Address::Account(OWNER), ENERGY, UpdateContractPayload {
            amount: Amount::zero(),
            address: ledger,
            receive_name: OwnedReceiveName::new_unchecked(format!("tab_ledger.{entrypoint}")),
            message: OwnedParameter::from_serial(param).expect("param"),
        })
        .expect("view")
        .parse_return_value()
        .expect("return value")
}

fn agent_record(chain: &Chain, ledger: ContractAddress, token: u64) -> Option<AgentRecord> { invoke(chain, ledger, "viewAgent", &token) }

fn events(r: &ContractInvokeSuccess) -> Vec<Event> {
    r.events().flat_map(|(_, es)| es.iter().map(|e| e.parse::<Event>().expect("event"))).collect()
}

#[test]
fn a_voucher_signed_by_the_real_agent_key_is_accepted() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");

    let ok = record(&mut chain, ledger, &params(&fx, &fx.first)).expect("first voucher");
    println!("recordVoucher energy: {}", ok.energy_used.energy);
    let tab = view(&chain, ledger, &fx).expect("tab exists");
    assert_eq!((tab.seq, tab.cumulative_amount, tab.limit), (1, 1000, LIMIT));

    record(&mut chain, ledger, &params(&fx, &fx.second)).expect("second voucher");
    let tab = view(&chain, ledger, &fx).expect("tab exists");
    assert_eq!((tab.seq, tab.cumulative_amount), (2, 2500));
}

#[test]
fn a_replayed_or_older_voucher_changes_nothing() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.second)).expect("second voucher");

    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.second))), Error::VoucherStale);
    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.first))), Error::VoucherStale);
    let tab = view(&chain, ledger, &fx).expect("tab exists");
    assert_eq!((tab.seq, tab.cumulative_amount), (2, 2500));
}

#[test]
fn a_voucher_signed_for_another_ledger_is_refused() {
    let fx = fixture();
    let (mut chain, other, _) = setup(&fx);
    // Same tab id, agent, seller, asset and limit on ledger 0,0; only the ledger address differs.
    open(&mut chain, OWNER, other, &fx, fx.agent, LIMIT).expect("open");
    assert_eq!(refused(record(&mut chain, other, &params(&fx, &fx.first))), Error::InvalidSignature);
    assert_eq!(view(&chain, other, &fx).expect("tab exists").seq, 0);
}

#[test]
fn a_changed_number_breaks_the_signature() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");

    let mut more = params(&fx, &fx.first);
    more.cumulative_amount += 1;
    assert_eq!(refused(record(&mut chain, ledger, &more)), Error::InvalidSignature);
    let mut later = params(&fx, &fx.first);
    later.expiry += 1;
    assert_eq!(refused(record(&mut chain, ledger, &later)), Error::InvalidSignature);
    let mut skipped = params(&fx, &fx.first);
    skipped.seq = 7;
    assert_eq!(refused(record(&mut chain, ledger, &skipped)), Error::InvalidSignature);
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").seq, 0);
}

#[test]
fn a_total_above_the_limit_is_refused_even_with_a_valid_signature() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, 2_000).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.first)).expect("1000 is within 2000");
    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.second))), Error::TabExhausted);
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").cumulative_amount, 1000);
}

#[test]
fn an_expired_voucher_is_refused() {
    let fx = fixture();
    // Block time one second past the voucher's expiry.
    let (mut chain, _, ledger) = setup_at(&fx, (fx.first.expiry + 1) * 1000);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.first))), Error::VoucherExpired);
}

#[test]
fn a_voucher_for_an_unknown_tab_is_refused() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.first))), Error::UnknownTab);
    assert_eq!(view(&chain, ledger, &fx), None);
}

#[test]
fn a_signature_from_keys_the_agent_does_not_hold_is_refused() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    // The stranger's account exists but holds no keys; the agent's signature cannot stand in.
    open(&mut chain, OWNER, ledger, &fx, STRANGER, LIMIT).expect("open");
    let e = refused(record(&mut chain, ledger, &params(&fx, &fx.first)));
    assert!(matches!(e, Error::WrongSigner | Error::InvalidSignature), "{e:?}");
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").seq, 0);
}

#[test]
fn only_the_owner_opens_tabs_and_a_tab_id_is_used_once() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    assert_eq!(refused(open(&mut chain, STRANGER, ledger, &fx, fx.agent, LIMIT)), Error::Unauthorized);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    // A second open must not reset the tab or raise its limit.
    assert_eq!(refused(open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT * 100)), Error::TabExists);
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").limit, LIMIT);

    let bad_asset = OpenTabParams { tab_id: [9u8; 16], asset: "CCD\nseq:1".into(), ..terms(&chain, &fx, fx.agent, LIMIT) };
    assert_eq!(refused(update(&mut chain, OWNER, ledger, "openTab", &bad_asset)), Error::MalformedText);
}

#[test]
fn a_tab_must_fall_due_in_the_future_and_have_a_grace_period() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    let past = OpenTabParams { due_at: now_s(&chain), ..terms(&chain, &fx, fx.agent, LIMIT) };
    assert_eq!(refused(update(&mut chain, OWNER, ledger, "openTab", &past)), Error::BadTerms);
    let no_grace = OpenTabParams { grace_seconds: 0, ..terms(&chain, &fx, fx.agent, LIMIT) };
    assert_eq!(refused(update(&mut chain, OWNER, ledger, "openTab", &no_grace)), Error::BadTerms);
    assert_eq!(view(&chain, ledger, &fx), None);
}

#[test]
fn delinquency_needs_the_grace_period_over_and_debt_outstanding() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.first)).expect("first voucher");

    // At the due date, and one second before the grace period ends: too early.
    advance(&mut chain, DUE_IN);
    assert_eq!(refused(mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable)), Error::GraceNotOver);
    advance(&mut chain, GRACE - 1);
    assert_eq!(refused(mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable)), Error::GraceNotOver);

    // Only the owner, and only once.
    advance(&mut chain, 1);
    assert_eq!(refused(mark(&mut chain, STRANGER, ledger, &fx, DelinquencyKind::Unreachable)), Error::Unauthorized);
    let ok = mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unresponsive).expect("delinquent");
    println!("markDelinquent energy: {}", ok.energy_used.energy);
    assert_eq!(refused(mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable)), Error::AlreadyDelinquent);

    let d = view(&chain, ledger, &fx).expect("tab exists").delinquent.expect("recorded");
    assert_eq!((d.kind, d.outstanding, d.at), (DelinquencyKind::Unresponsive, 1000, now_s(&chain)));
}

#[test]
fn a_delinquent_tab_takes_no_new_vouchers_but_a_late_settlement_still_counts() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.first)).expect("first voucher");
    advance(&mut chain, DUE_IN + GRACE);
    mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable).expect("delinquent");

    // A validly signed, unexpired voucher is still refused: the tab is frozen.
    assert_eq!(refused(record(&mut chain, ledger, &params(&fx, &fx.second))), Error::TabFrozen);
    settle(&mut chain, OWNER, ledger, &fx, 1000).expect("late settlement");
    let tab = view(&chain, ledger, &fx).expect("tab exists");
    assert_eq!((tab.cumulative_amount, tab.settled_amount), (1000, 1000));
    assert!(tab.delinquent.is_some(), "the delinquency record stays after a late payment");
}

#[test]
fn a_settlement_cannot_exceed_what_the_agent_signed_for() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    // No voucher recorded yet: nothing can be settled.
    assert_eq!(refused(settle(&mut chain, OWNER, ledger, &fx, 1)), Error::SettlementTooLarge);
    record(&mut chain, ledger, &params(&fx, &fx.first)).expect("first voucher");

    assert_eq!(refused(settle(&mut chain, STRANGER, ledger, &fx, 400)), Error::Unauthorized);
    let ok = settle(&mut chain, OWNER, ledger, &fx, 400).expect("partial settlement");
    println!("recordSettlement energy: {}", ok.energy_used.energy);
    assert_eq!(refused(settle(&mut chain, OWNER, ledger, &fx, 601)), Error::SettlementTooLarge);
    assert_eq!(refused(settle(&mut chain, OWNER, ledger, &fx, 0)), Error::SettlementTooLarge);
    assert_eq!(refused(settle(&mut chain, OWNER, ledger, &fx, u64::MAX)), Error::SettlementTooLarge);
    settle(&mut chain, OWNER, ledger, &fx, 600).expect("rest of the debt");
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").settled_amount, 1000);

    // Fully settled: after the grace period there is nothing to be delinquent on.
    advance(&mut chain, DUE_IN + GRACE);
    assert_eq!(refused(mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable)), Error::NothingOutstanding);
    assert_eq!(view(&chain, ledger, &fx).expect("tab exists").delinquent, None);
}

#[test]
fn a_tab_names_the_agent_token_and_owner_and_the_ledger_counts_tabs_per_agent() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    assert_eq!(agent_record(&chain, ledger, TOKEN), None);
    let ok = open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    assert_eq!(events(&ok), vec![Event::TabOpened {
        tab_id: fx.tab_id, agent_token: TOKEN, agent: fx.agent, owner: AGENT_OWNER, pay_to: fx.pay_to, limit: LIMIT,
    }]);
    let tab = view(&chain, ledger, &fx).expect("tab exists");
    assert_eq!((tab.agent_token, tab.owner), (TOKEN, AGENT_OWNER));

    let second = OpenTabParams { tab_id: [5u8; 16], ..terms(&chain, &fx, fx.agent, LIMIT) };
    update(&mut chain, OWNER, ledger, "openTab", &second).expect("second tab for the same agent");
    assert_eq!(agent_record(&chain, ledger, TOKEN), Some(AgentRecord { tabs_opened: 2, ..AgentRecord::default() }));
    assert_eq!(agent_record(&chain, ledger, TOKEN + 1), None);
}

#[test]
fn delinquency_is_keyed_to_the_agent_token_and_a_late_payment_reduces_it() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.second)).expect("voucher");
    advance(&mut chain, DUE_IN + GRACE);
    let ok = mark(&mut chain, OWNER, ledger, &fx, DelinquencyKind::Unreachable).expect("delinquent");
    assert_eq!(events(&ok), vec![Event::AgentDelinquent {
        tab_id: fx.tab_id, agent_token: TOKEN, agent: fx.agent, owner: AGENT_OWNER, kind: DelinquencyKind::Unreachable, outstanding: 2500,
    }]);
    let rec = |c: &Chain| agent_record(c, ledger, TOKEN).expect("record");
    assert_eq!(rec(&chain), AgentRecord { tabs_opened: 1, delinquencies: 1, delinquent_outstanding: 2500, last_delinquent_tab: Some(fx.tab_id) });

    settle(&mut chain, OWNER, ledger, &fx, 1000).expect("late partial payment");
    assert_eq!(rec(&chain).delinquent_outstanding, 1500);
    settle(&mut chain, OWNER, ledger, &fx, 1500).expect("rest");
    let r = rec(&chain);
    assert_eq!((r.delinquencies, r.delinquent_outstanding), (1, 0), "the delinquency stays on record after it is paid");
}

#[test]
fn a_settlement_before_delinquency_does_not_touch_the_agent_record() {
    let fx = fixture();
    let (mut chain, _, ledger) = setup(&fx);
    open(&mut chain, OWNER, ledger, &fx, fx.agent, LIMIT).expect("open");
    record(&mut chain, ledger, &params(&fx, &fx.first)).expect("voucher");
    settle(&mut chain, OWNER, ledger, &fx, 1000).expect("on-time settlement");
    assert_eq!(agent_record(&chain, ledger, TOKEN), Some(AgentRecord { tabs_opened: 1, ..AgentRecord::default() }));
}

#[test]
fn the_ledger_reports_its_owner_network_and_registry() {
    let fx = fixture();
    let (chain, _, ledger) = setup(&fx);
    let info: LedgerInfo = invoke(&chain, ledger, "viewLedger", &());
    assert_eq!(info, LedgerInfo { owner: OWNER, network: fx.network.clone(), registry: REGISTRY });
}

/// Cross-language pin: the bytes the contract (de)serializes for each parameter and view, from
/// `facilitator/test/fixtures.ledger-encoding.json`. `facilitator/test/ledger.unit.test.ts` checks
/// the TypeScript encoders and decoders against the same file, so the two cannot drift apart.
#[test]
fn parameter_and_view_bytes_match_the_facilitator_fixture() {
    use concordium_std::to_bytes;
    use tab_ledger::{Delinquency, LedgerInfo};
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../facilitator/test/fixtures.ledger-encoding.json");
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).expect("fixture file")).expect("fixture json");
    let hexs = |b: Vec<u8>| b.iter().map(|x| format!("{x:02x}")).collect::<String>();
    let want = |k: &str| j[k].as_str().expect(k).to_string();
    let (agent, owner, pay_to) = (AccountAddress([0xa1; 32]), AccountAddress([0xb2; 32]), AccountAddress([0xc3; 32]));
    let tab_id: TabId = hex("00112233445566778899aabbccddeeff");

    let init = InitParams { network: "ccd:4221332d34e1694168c2a0c0b3fd0f27".into(), registry: REGISTRY };
    assert_eq!(hexs(to_bytes(&init)), want("init"));
    let open = OpenTabParams { tab_id, agent_token: 42, agent, owner, pay_to, asset: "CCD".into(), limit: 5000, due_at: 1_800_000_000, grace_seconds: 259_200 };
    assert_eq!(hexs(to_bytes(&open)), want("openTab"));
    let tab = Tab {
        agent_token: 42, agent, owner, pay_to, asset: "CCD".into(), limit: 5000, seq: 3, cumulative_amount: 2500, due_at: 1_800_000_000,
        grace_seconds: 60, settled_amount: 1000, delinquent: Some(Delinquency { kind: DelinquencyKind::Unresponsive, at: 1_800_000_100, outstanding: 1500 }),
    };
    assert_eq!(hexs(to_bytes(&Some(tab))), want("viewTab"));
    let rec = AgentRecord { tabs_opened: 3, delinquencies: 1, delinquent_outstanding: 1500, last_delinquent_tab: Some(tab_id) };
    assert_eq!(hexs(to_bytes(&Some(rec))), want("viewAgent"));
    let info = LedgerInfo { owner, network: "ccd:4221332d34e1694168c2a0c0b3fd0f27".into(), registry: REGISTRY };
    assert_eq!(hexs(to_bytes(&info)), want("viewLedger"));
}
