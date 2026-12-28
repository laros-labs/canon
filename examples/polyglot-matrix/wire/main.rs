// The runner assembles these modules in a temporary crate next to the probe.
#[path = "_runtime.canon.rs"] mod _runtime;
#[path = "vault_views.canon.rs"] mod vault_views;
#[path = "vault_views.serde.canon.rs"] mod views_serde;

fn main() {
    let fixtures: serde_json::Value = serde_json::from_reader(std::io::stdin()).unwrap();
    for case in fixtures.as_array().unwrap() {
        let wire = &case["wire"];
        let json = wire.to_string();
        let decoded = match case["type"].as_str().unwrap() {
            "PublicAccount" => views_serde::from_serde_json_public_account(&json)
                .and_then(|v| serde_json::to_value(views_serde::SerdePublicAccount(v))),
            "PublicBundle" => views_serde::from_serde_json_public_bundle(&json)
                .and_then(|v| serde_json::to_value(views_serde::SerdePublicBundle(v))),
            _ => panic!("unknown wire type"),
        };
        if case["valid"] == true {
            assert_eq!(decoded.unwrap(), *wire, "{}", case["name"]);
        } else {
            assert!(decoded.is_err(), "accepted {}", case["name"]);
        }
    }
}
