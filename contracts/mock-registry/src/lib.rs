//! Test double of the CIS-8004 Agent Registry, for `tab-ledger`'s contract tests (D-031).
//!
//! Same contract name and entrypoint as the real registry (`CIS-8004.agentOf`, parameter a CIS-2
//! token id: u8 length + bytes). `agentOf` returns exactly the bytes a test stored with `setAgent`,
//! so the tests can feed `tab-ledger` the real return bytes read from the testnet registry
//! (`facilitator/test/fixtures.registry-live.testnet.json`). An unknown token returns `00` (None),
//! as the live registry does. Never deployed anywhere but a local test chain.
#![cfg_attr(target_arch = "wasm32", no_std)]
use concordium_std::*;

#[derive(Serial, DeserialWithState)]
#[concordium(state_parameter = "S")]
pub struct State<S = StateApi> {
    agents: StateMap<Vec<u8>, Vec<u8>, S>,
}

/// `token`: the CIS-2 token id bytes (for TokenIdU64, 8 bytes little-endian). `raw`: the complete
/// return value of agentOf for it, option tag included.
#[derive(Serialize, SchemaType)]
pub struct SetAgentParams {
    pub token: Vec<u8>,
    pub raw: Vec<u8>,
}

/// Raw bytes written as they are, without a length prefix.
pub struct Raw(Vec<u8>);
impl Serial for Raw {
    fn serial<W: Write>(&self, out: &mut W) -> Result<(), W::Err> { out.write_all(&self.0) }
}

#[init(contract = "CIS-8004")]
fn init(_ctx: &InitContext, state_builder: &mut StateBuilder) -> InitResult<State> {
    Ok(State { agents: state_builder.new_map() })
}

#[receive(contract = "CIS-8004", name = "setAgent", parameter = "SetAgentParams", mutable)]
fn set_agent(ctx: &ReceiveContext, host: &mut Host<State>) -> ReceiveResult<()> {
    let p: SetAgentParams = ctx.parameter_cursor().get()?;
    let _ = host.state_mut().agents.insert(p.token, p.raw);
    Ok(())
}

#[receive(contract = "CIS-8004", name = "agentOf")]
fn agent_of(ctx: &ReceiveContext, host: &Host<State>) -> ReceiveResult<Raw> {
    let mut cur = ctx.parameter_cursor();
    let len: u8 = cur.get()?;
    let mut token = vec![0u8; len as usize];
    cur.read_exact(&mut token)?;
    Ok(Raw(host.state().agents.get(&token).map(|v| v.clone()).unwrap_or_else(|| vec![0u8])))
}
