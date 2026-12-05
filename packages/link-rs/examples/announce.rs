// Announces a fake application for a few seconds: `OPENCODE_LINK_DEBUG=1 cargo run --example announce -- <rpc>`.
use opencode_link::{Config, Document, Link};
use std::time::Duration;

fn main() {
    let rpc = std::env::args().nth(1).unwrap_or_else(|| "neuralnomads.fyrox".into());
    let config = Config {
        rpc,
        protocol: 1,
        host_version: "0.1.0".into(),
        app_version: "2.0.0-rc.1".into(),
        capabilities: serde_json::json!({ "methods": ["hello"], "operations": [], "undo": "none", "background": false }),
        offer_prefix: "example".into(),
        reply_timeout: Duration::from_secs(10),
    };
    let document = Document { script_handle: "h-1".into(), label: "Example app".into(), revision: 0, document: None };
    let _link = Link::start(config, document, || {}).expect("listen");
    std::thread::sleep(Duration::from_secs(7));
}
