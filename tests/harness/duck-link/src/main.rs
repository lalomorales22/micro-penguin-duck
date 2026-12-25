//! Interop harness for micro-penguin-duck's `server/duck/*.ts`.
//!
//! Every handshake and every record here is produced by Pollen's own `duck-auth` crate, fetched
//! from their repository at a pinned commit and unmodified, so a TypeScript peer that talks to
//! this talks to the robot's code.
//!
//!   gateway <key hex> <robot id> <target host:port>
//!       What `duck-gateway`'s `serve_one` does: listen, `tcp::robot_handshake`, then join the
//!       connection to a plain TCP service with `tcp::proxy`.
//!   client <key hex> <robot id> <target host:port>
//!       What the phone app's `wifi_lane.rs` / `media_proxy.rs` do: listen for a plain local
//!       connection, dial the target, `tcp::app_handshake`, then `tcp::proxy`.
//!   vectors
//!       Known-answer vectors from the pinned `snow`, with fixed ephemeral keys.
//!
//! `gateway` and `client` print `LISTENING <port>` once, then one line per event.

use std::time::Duration;

use duck_auth::{tcp, ClientStart, RobotConfirm};
use tokio::net::{TcpListener, TcpStream};

// The two constants `duck-auth` keeps private (duck-auth/src/lib.rs:13-15), repeated only for
// `vectors`, which has to build its own snow state to pin the ephemeral keys. `cross_check`
// below proves these still match the crate.
const PATTERN: &str = "Noise_NNpsk0_25519_ChaChaPoly_SHA256";
const CLIENT_CONFIRM: &[u8] = b"microduck client confirmed v1";
const ROBOT_CONFIRM: &[u8] = b"microduck robot confirmed v1";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn key_from_hex(text: &str) -> [u8; 32] {
    assert!(text.len() == 64 && text.is_ascii(), "the key is 64 hex characters");
    let mut key = [0u8; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).expect("the key is hexadecimal");
    }
    key
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Gateway,
    Client,
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    match words.as_slice() {
        ["vectors"] => vectors(),
        ["gateway", key, id, target] => forward(Role::Gateway, key, id, target).await,
        ["client", key, id, target] => forward(Role::Client, key, id, target).await,
        _ => {
            eprintln!("usage: duck-link-harness vectors | (gateway|client) <key hex> <robot id> <host:port>");
            std::process::exit(2);
        }
    }
}

async fn forward(role: Role, key: &str, id: &str, target: &str) {
    let key = key_from_hex(key);
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    println!("LISTENING {}", listener.local_addr().expect("address").port());
    loop {
        let (stream, _) = listener.accept().await.expect("accept");
        let (id, target) = (id.to_owned(), target.to_owned());
        tokio::spawn(async move {
            match role {
                Role::Gateway => gateway_session(stream, key, &id, &target).await,
                Role::Client => client_session(stream, key, &id, &target).await,
            }
        });
    }
}

/// `duck-gateway/src/main.rs:142-172`, with the 10 s authentication budget it uses.
async fn gateway_session(mut remote: TcpStream, key: [u8; 32], id: &str, target: &str) {
    let handshake = tokio::time::timeout(
        Duration::from_secs(10),
        tcp::robot_handshake(&mut remote, &key, id),
    )
    .await;
    let session = match handshake {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => return println!("AUTH_FAILED {error}"),
        Err(_) => return println!("AUTH_TIMEOUT"),
    };
    println!("AUTH_OK");
    let Ok(local) = TcpStream::connect(target).await else {
        return println!("TARGET_UNREACHABLE");
    };
    match tcp::proxy(local, remote, session).await {
        Ok(()) => println!("SESSION_ENDED ok"),
        Err(error) => println!("SESSION_ENDED {error}"),
    }
}

/// `microduck-app/src-tauri/src/wifi_lane.rs:215-237`, with its 5 s handshake budget.
async fn client_session(local: TcpStream, key: [u8; 32], id: &str, target: &str) {
    let Ok(mut remote) = TcpStream::connect(target).await else {
        return println!("TARGET_UNREACHABLE");
    };
    let handshake = tokio::time::timeout(
        Duration::from_secs(5),
        tcp::app_handshake(&mut remote, &key, id),
    )
    .await;
    let session = match handshake {
        Ok(Ok(session)) => session,
        Ok(Err(error)) => return println!("AUTH_FAILED {error}"),
        Err(_) => return println!("AUTH_TIMEOUT"),
    };
    println!("AUTH_OK");
    match tcp::proxy(local, remote, session).await {
        Ok(()) => println!("SESSION_ENDED ok"),
        Err(error) => println!("SESSION_ENDED {error}"),
    }
}

/// The handshake `duck-auth` builds (duck-auth/src/lib.rs:70-83), with a pinned ephemeral key.
fn pinned(psk: &[u8; 32], id: &str, ephemeral: &[u8; 32], initiator: bool) -> snow::HandshakeState {
    let prologue = format!("microduck-ble-auth-v1:{id}");
    let builder = snow::Builder::new(PATTERN.parse().unwrap())
        .psk(0, psk)
        .unwrap()
        .prologue(prologue.as_bytes())
        .unwrap()
        .fixed_ephemeral_key_for_testing_only(ephemeral);
    if initiator {
        builder.build_initiator().unwrap()
    } else {
        builder.build_responder().unwrap()
    }
}

/// A snow state built by `pinned` must complete a handshake with the real crate, in both roles:
/// that is what makes the vectors below vectors of `duck-auth` and not of a look-alike.
fn cross_check(psk: &[u8; 32], id: &str) {
    let mut buffer = vec![0u8; 65535];

    // snow initiator (pinned) against duck-auth's robot side.
    let mut phone = pinned(psk, id, &[0x33; 32], true);
    let len = phone.write_message(&[], &mut buffer).unwrap();
    let (robot, challenge) = RobotConfirm::respond(psk, id, &buffer[..len]).expect("robot side accepts");
    assert_eq!(phone.read_message(&challenge, &mut buffer).unwrap(), 0);
    let mut phone = phone.into_transport_mode().unwrap();
    let len = phone.write_message(CLIENT_CONFIRM, &mut buffer).unwrap();
    let (_session, ready) = robot.receive(&buffer[..len]).expect("robot side confirms");
    let len = phone.read_message(&ready, &mut buffer).unwrap();
    assert_eq!(&buffer[..len], ROBOT_CONFIRM);

    // duck-auth's phone side against a snow responder (pinned).
    let (client, first) = ClientStart::begin(psk, id).unwrap();
    let mut robot = pinned(psk, id, &[0x44; 32], false);
    assert_eq!(robot.read_message(&first, &mut buffer).unwrap(), 0);
    let len = robot.write_message(&[], &mut buffer).unwrap();
    let (client, proof) = client.receive(&buffer[..len]).expect("phone side accepts");
    let mut robot = robot.into_transport_mode().unwrap();
    let len = robot.read_message(&proof, &mut buffer).unwrap();
    assert_eq!(&buffer[..len], CLIENT_CONFIRM);
    let len = robot.write_message(ROBOT_CONFIRM, &mut buffer).unwrap();
    client.receive(&buffer[..len]).expect("phone side confirms");
}

struct Case {
    name: &'static str,
    psk: [u8; 32],
    id: &'static str,
    initiator_ephemeral: [u8; 32],
    responder_ephemeral: [u8; 32],
}

fn counting(from: u8) -> [u8; 32] {
    let mut bytes = [0u8; 32];
    for (i, byte) in bytes.iter_mut().enumerate() {
        *byte = from.wrapping_add(i as u8);
    }
    bytes
}

fn vectors() {
    let cases = [
        Case {
            name: "counting key",
            psk: counting(0x00),
            id: "duck-test",
            initiator_ephemeral: counting(0x40),
            responder_ephemeral: counting(0x80),
        },
        Case {
            name: "another key and id",
            psk: [0x42; 32],
            id: "robot-123",
            initiator_ephemeral: [0x11; 32],
            responder_ephemeral: [0xfe; 32],
        },
    ];
    let mut out = Vec::new();
    for case in &cases {
        cross_check(&case.psk, case.id);
        out.push(vector(case));
    }
    println!("[\n{}\n]", out.join(",\n"));
}

fn vector(case: &Case) -> String {
    let mut buffer = vec![0u8; 65535];
    let mut phone = pinned(&case.psk, case.id, &case.initiator_ephemeral, true);
    let mut robot = pinned(&case.psk, case.id, &case.responder_ephemeral, false);

    let len = phone.write_message(&[], &mut buffer).unwrap();
    let message1 = buffer[..len].to_vec();
    assert_eq!(robot.read_message(&message1, &mut buffer).unwrap(), 0);
    let len = robot.write_message(&[], &mut buffer).unwrap();
    let message2 = buffer[..len].to_vec();
    assert_eq!(phone.read_message(&message2, &mut buffer).unwrap(), 0);
    let handshake_hash = phone.get_handshake_hash().to_vec();
    assert_eq!(handshake_hash, robot.get_handshake_hash());

    let mut phone = phone.into_transport_mode().unwrap();
    let mut robot = robot.into_transport_mode().unwrap();
    let mut records = Vec::new();
    // The two confirmations first, exactly as `ClientStart::receive` and `RobotConfirm::receive`
    // send them, then application data each way: empty, short, and a full 4096-byte read.
    let big: Vec<u8> = (0..4096u32).map(|i| (i * 31 + 7) as u8).collect();
    let script: [(bool, &[u8]); 7] = [
        (true, CLIENT_CONFIRM),
        (false, ROBOT_CONFIRM),
        (true, b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"hello\",\"params\":{\"api_version\":79}}\n"),
        (false, b""),
        (false, b"quack"),
        (true, &big),
        (true, b"second in a row"),
    ];
    for (from_phone, plaintext) in script {
        let (sender, receiver) = if from_phone { (&mut phone, &mut robot) } else { (&mut robot, &mut phone) };
        let len = sender.write_message(plaintext, &mut buffer).unwrap();
        let ciphertext = buffer[..len].to_vec();
        let len = receiver.read_message(&ciphertext, &mut buffer).unwrap();
        assert_eq!(&buffer[..len], plaintext);
        records.push(format!(
            "      {{ \"from\": \"{}\", \"plaintext\": \"{}\", \"ciphertext\": \"{}\" }}",
            if from_phone { "initiator" } else { "responder" },
            hex(plaintext),
            hex(&ciphertext)
        ));
    }

    format!(
        "  {{\n    \"name\": \"{}\",\n    \"psk\": \"{}\",\n    \"robotId\": \"{}\",\n    \
         \"initiatorEphemeral\": \"{}\",\n    \"responderEphemeral\": \"{}\",\n    \
         \"message1\": \"{}\",\n    \"message2\": \"{}\",\n    \"handshakeHash\": \"{}\",\n    \
         \"records\": [\n{}\n    ]\n  }}",
        case.name,
        hex(&case.psk),
        case.id,
        hex(&case.initiator_ephemeral),
        hex(&case.responder_ephemeral),
        hex(&message1),
        hex(&message2),
        hex(&handshake_hash),
        records.join(",\n")
    )
}
