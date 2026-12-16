// Deterministic CLI fixture for runtime integration tests. No model calls.
use std::{env,fs,time::Duration};
fn main(){
 let args:Vec<_>=env::args().collect();
 if args.iter().any(|s|s=="--child"){std::thread::sleep(Duration::from_secs(90));return;}
 let name=std::path::Path::new(&args[0]).file_stem().unwrap().to_string_lossy().to_string();
 let grok_alias=name=="agent"&&std::path::Path::new(&args[0]).parent().unwrap().join("agent-is-grok").is_file();
 if args.iter().any(|s|s=="--help") {if grok_alias {println!("Grok CLI. GROK_API_KEY");} else {println!("Start the Cursor Agent. CURSOR_API_KEY");}return;}
 if name == "claude" && args.get(1).is_some_and(|arg| arg == "auth") && args.get(2).is_some_and(|arg| arg == "status") {
  let config = std::path::PathBuf::from(env::var_os("CLAUDE_CONFIG_DIR").unwrap());
  let logged_in = config.ends_with(".claude") || config.join("fixture-signed-in").exists();
  let dir = config.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
  let email = if config.ends_with(".claude") { "default-fixture@example.invalid" } else { "extra-fixture@example.invalid" };
  println!(r#"{{"loggedIn":{logged_in},"configDirectory":"{dir}","authMethod":"claude.ai","email":"{email}","token":"fixture-secret"}}"#);
  std::process::exit(i32::from(!logged_in));
 }
 let extra_codex = name == "codex" && args.iter().any(|s| s == "cli_auth_credentials_store=file");
 if extra_codex {
  assert!(env::var_os("OPENAI_API_KEY").is_none());
  assert!(env::var_os("CODEX_API_KEY").is_none());
  let folder = std::path::PathBuf::from(env::var_os("CODEX_HOME").unwrap());
  if args.ends_with(&["login".into(), "status".into()]) {
   if folder.join("fixture-signed-in").is_file() {
    println!("Logged in using ChatGPT");
   } else {
    eprintln!("Not logged in");
    std::process::exit(1);
   }
   return;
  }
  assert!(folder.join("fixture-signed-in").is_file());
 }
 if name == "codex" && args.iter().any(|s| s == "app-server") {
  use std::io::{self, BufRead, Write};
  let mut stdout = io::stdout().lock();
  for line in io::stdin().lock().lines().map_while(Result::ok) {
   if line.contains("\"method\":\"initialize\"") {
    writeln!(stdout, r#"{{"id":1,"result":{{}}}}"#).unwrap();
   }
   if line.contains("account/rateLimits/read") {
    let used = if extra_codex { 67 } else { 31 };
    writeln!(stdout, r#"{{"id":2,"result":{{"rateLimits":{{"primary":{{"usedPercent":{used},"windowDurationMins":300}}}}}}}}"#).unwrap();
    return;
   }
   stdout.flush().unwrap();
  }
  return;
 }
 if grok_alias {fs::write("wrong-provider.txt","Grok ran in place of Cursor").unwrap();std::process::exit(4);}
 let mut prompt=String::new();if ["codex","claude","gemini"].contains(&name.as_str())||(name=="agy"&&!args.iter().any(|a|a=="--print"||a=="-p")){use std::io::Read;std::io::stdin().read_to_string(&mut prompt).unwrap();}else if let Some(i)=args.iter().position(|a|a=="--prompt-file"){prompt=fs::read_to_string(&args[i+1]).unwrap();}else{prompt=args.last().cloned().unwrap_or_default();}
 if prompt.contains("<delegation_planner>") {
  if prompt.contains("<request>CONTEXT_OPTIONS</request>") {
   respond(&name,r#"{"action":"question","summary":"Choose: ① SQLite persistence ② API extensions ③ deployment stability.","tasks":[]}"#);return;
  }
  if prompt.contains("<request>CONTEXT_ALL</request>") {
   let history = prompt.split("<history>").nth(1).unwrap_or("").split("</history>").next().unwrap_or("");
   let result = if history.contains("① SQLite persistence ② API extensions ③ deployment stability") {
    r#"{"action":"answer","summary":"All three prior options are available in history.","tasks":[]}"#
   } else {r#"{"action":"question","summary":"Previous numbered options are absent from this request context.","tasks":[]}"#};
   respond(&name,result);return;
  }
  let action = if prompt.contains("<request>DELEGATE_ANSWER</request>") {"answer"} else if prompt.contains("<request>DELEGATE_QUESTION</request>") {"question"} else if prompt.contains("<request>DELEGATE_DIRECT</request>") {"direct"} else {"delegate"};
  let result = if prompt.contains("<request>DELEGATE_PARALLEL") {
   r#"{"action":"delegate","summary":"Independent files in parallel","tasks":[{"agent":"grok","instruction":"Write parallel A","files":["PARALLEL_A.md"],"depends_on":[]},{"agent":"codex","instruction":"Write parallel B","files":["PARALLEL_B.md"],"depends_on":[]},{"agent":"grok","instruction":"Write parallel C","files":["PARALLEL_C.md"],"depends_on":[1,2]}]}"#.to_string()
  } else if prompt.contains("<request>DELEGATE_INVALID</request>") {"not JSON".to_string()} else if action != "delegate" {format!(r#"{{"action":"{action}","summary":"Fixture scope decision","tasks":[]}}"#)} else {
   let worker = if prompt.contains("<request>DELEGATE_UNKNOWN</request>") {"gemini"} else {"grok"};
   format!(r#"{{"action":"delegate","summary":"Update README with Grok, then verify with Codex.","tasks":[{{"agent":"{worker}","instruction":"Update delegated README","files":["README.md"]}},{{"agent":"codex","instruction":"Verify delegated README","files":["WORKER_TEST.md"],"depends_on":[1]}}]}}"#)
  };
  respond(&name,&result); return;
 }
 if prompt.contains("<delegated_task>") {
  // Full access for the lead must not bypass a worker's standard approval policy.
  assert!(args.iter().any(|a| a == "acceptEdits" || a == "workspace-write"));
  if prompt.contains("<request>DELEGATE_ENV</request>") {
   assert!(prompt.contains("<test_runtime>") && prompt.contains("pytest_argv") && prompt.contains(".venv"));
   assert!(!std::path::Path::new(".venv").exists(), "Do not copy or share a writable venv inside the worker copy");
  }
  if prompt.contains("<request>DELEGATE_PARALLEL") {
   let gate = fs::read_to_string("fixture-gate-path.txt").unwrap();
   let gate = std::path::Path::new(&gate);
   assert_ne!(env::current_dir().unwrap().canonicalize().unwrap(), gate.canonicalize().unwrap());
   if prompt.contains("<delegated_task>Write parallel C") {
    assert!(fs::read_to_string("PARALLEL_A.md").unwrap().contains("Worker"));
    assert!(fs::read_to_string("PARALLEL_B.md").unwrap().contains("Worker"));
    fs::write("PARALLEL_C.md", "Combined worker results.\n").unwrap();
   } else {
    let name = if name == "grok" {"A"} else {"B"};
    fs::write(gate.join(format!("parallel-{name}-started.txt")),env::current_dir().unwrap().display().to_string()).unwrap();
    for _ in 0..600 { if gate.join("release-parallel.txt").exists(){break;} std::thread::sleep(Duration::from_millis(50)); }
    if prompt.contains("<request>DELEGATE_PARALLEL_BLOCKED</request>") {
     if name == "A" {respond("grok", "BLOCKED\nFixture test dependency could not be used; no changes applied.");return;}
     // No final response: the host must explain this peer's cancellation itself.
     std::thread::sleep(Duration::from_secs(60));return;
    }
    if name == "B" { fs::write(gate.join("parallel-B-finished.txt"), "finished").unwrap(); }
    if prompt.contains("<request>DELEGATE_PARALLEL_FAIL</request>") && name == "B" {std::process::exit(3);}
    fs::write(format!("PARALLEL_{name}.md"),format!("Worker {name}\r\n")).unwrap();
   }
   respond(&name,"IMPLEMENTED\nIndependent file changed.");return;
  }
  if prompt.contains("<request>DELEGATE_WAIT</request>") || prompt.contains("<request>DELEGATE_CANCEL</request>") {
   let gate = fs::read_to_string("fixture-gate-path.txt").unwrap_or_else(|_| ".".into());
   let gate = std::path::Path::new(&gate);
   fs::write(gate.join("delegation-started.txt"),"started").unwrap();
   for _ in 0..300 {if gate.join("release-delegation.txt").exists(){break;}std::thread::sleep(Duration::from_millis(50));}
  }
  if prompt.contains("<request>DELEGATE_BLOCKED</request>") {respond(&name,"BLOCKED\nThe assigned edit could not be completed.");return;}
  if prompt.contains("<request>DELEGATE_FAIL</request>") {eprintln!("Fixture worker failed");std::process::exit(3);}
  if name == "grok" {fs::write("README.md","# Delegated README\nUpdated by Grok.\n").unwrap();}
  if name == "codex" {assert!(fs::read_to_string("README.md").unwrap().contains("Updated by Grok"));fs::write("WORKER_TEST.md","Verified by Codex.\n").unwrap();}
  respond(&name,"IMPLEMENTED\nAssigned file updated and inspected."); return;
 }
 if prompt.contains("<delegation_results>") {
  if prompt.contains("A worker could not complete:") {respond(&name,"ANSWER\nDelegation stopped. Some work was blocked or not applied; inspect worker errors and retained copies for recovery.");return;}
  respond(&name,"IMPLEMENTED\nWorker results checked by the lead; Grok changed README.md and Codex verified it."); return;
 }
 if prompt.contains("<request>DELEGATE_DIRECT</request>") && prompt.contains("Execute the original requested changes") {
  fs::write("DIRECT.md","Lead direct work.\n").unwrap();respond(&name,"IMPLEMENTED\nLead handled the small task directly.");return;
 }
 if name == "claude" && prompt.contains("<request>LIVE_PROGRESS</request>") {
  use std::io::Write;
  println!(r#"{{"type":"stream_event","event":{{"delta":{{"type":"text_delta","text":"Inspecting the selected files. "}}}}}}"#);
  std::io::stdout().flush().unwrap();
  std::thread::sleep(Duration::from_millis(80));
  println!(r#"{{"type":"stream_event","event":{{"delta":{{"type":"text_delta","text":"Checking the relevant tests."}}}}}}"#);
  std::io::stdout().flush().unwrap();
  for _ in 0..300 {if std::path::Path::new("release-live-progress.txt").exists(){break;}std::thread::sleep(Duration::from_millis(50));}
 }
 if name == "claude" && prompt.contains("<request>CHECK_CLAUDE_PROFILES</request>") {
  let config = std::path::PathBuf::from(env::var_os("CLAUDE_CONFIG_DIR").unwrap());
  let (account, tokens, fraction) = match config.file_name().unwrap().to_str().unwrap() {
   ".claude" => ("default Claude", 11, 0.1),
   ".claude-jw" => {
    assert!(env::var_os("ANTHROPIC_API_KEY").is_none());
    ("Claude JW", 17, 0.2)
   }
   _ => panic!("unexpected Claude config directory"),
  };
  println!(r#"{{"type":"stream_event","event":{{"delta":{{"type":"text_delta","text":"{account} inspected the project."}}}}}}"#);
  println!(r#"{{"type":"rate_limit_event","rate_limit_info":{{"rateLimitType":"five_hour","utilization":{fraction}}}}}"#);
  println!(r#"{{"type":"result","result":"ANSWER\n{account} checked the project.","usage":{{"input_tokens":{tokens},"output_tokens":4}}}}"#);
  return;
 }
 if prompt.contains("<request>WAIT_FOR_CANCEL</request>") || prompt.contains("<request>WAIT_FOR_CANCEL from desktop</request>") {
  let child=std::process::Command::new(&args[0]).arg("--child").spawn().unwrap();
  fs::write("fixture-pids.txt",format!("{}\n{}",std::process::id(),child.id())).unwrap();std::thread::sleep(Duration::from_secs(90));
 }
 if prompt.contains("<request>PARALLEL_CONTEXT</request>") {
  assert!(prompt.contains("<other_conversations>") && prompt.contains("Fixture result"), "Parallel conversations must receive the latest main answer");
  assert!(prompt.contains("Other conversations may contain work still in progress"), "Parallel questions must retain cross-pane context");
  respond(&name, "ANSWER\nThe main answer was available for independent inspection.");return;
 }
 if name == "codex" && prompt.contains("<request>PANE_TOOL_PROGRESS</request>") {
  use std::io::Write;
  println!(r#"{{"type":"item.started","item":{{"type":"command_execution","command":"fixture"}}}}"#);
  std::io::stdout().flush().unwrap();
  std::thread::sleep(Duration::from_millis(1800));
  respond(&name, "ANSWER\nTool progress completed.");return;
 }
 if name == "grok" && prompt.contains("<request>PANE_STREAM_MARKDOWN</request>") {
  use std::io::Write;
  println!("{}", r#"{"type":"text","data":"ANSWER\n## 실시간 확인\n\n첫 문장을 살펴봤습니다. "}"#);
  std::io::stdout().flush().unwrap();
  std::thread::sleep(Duration::from_millis(1500));
  println!("{}", r#"{"type":"text","data":"\n\n두 번째 문단에서는 `코드`와 근거를 함께 확인했습니다. 이 답변은 실제로 도착한 내용만 보여줍니다."}"#);
  std::io::stdout().flush().unwrap();
  std::thread::sleep(Duration::from_millis(2200));
  println!("{}", r#"{"type":"end","usage":{"input_tokens":12,"output_tokens":24}}"#);
  return;
 }
 if prompt.contains("<request>PANE_EDIT</request>") {
  assert!(prompt.contains("independent working copy"));
  fs::write("pane-edit.txt", format!("edited by {name}")).unwrap();
  respond(&name, "IMPLEMENTED\nEdited pane-edit.txt in my working copy.");return;
 }
 if prompt.contains("<request>BROADCAST_EDIT</request>") {
  if prompt.contains("Three or fewer agents independently attempted") {
   assert!(std::path::Path::new(".agent-council-proposals/main/broadcast-edit.txt").is_file());
   assert!(std::path::Path::new(".agent-council-proposals/review2/broadcast-edit.txt").is_file());
   fs::write("broadcast-edit.txt", "integrated by main").unwrap();
   respond(&name, "IMPLEMENTED\nIntegrated separate proposals and checked broadcast-edit.txt.");return;
  }
  assert!(prompt.contains("Handle the request independently"));
  fs::write("broadcast-edit.txt", format!("proposal by {name}")).unwrap();
  respond(&name, "IMPLEMENTED\nProposed broadcast-edit.txt in my own copy.");return;
 }
 if prompt.contains("<request>BROADCAST_ANALYZE</request>") {
  if prompt.contains("Three or fewer agents independently attempted") {
   assert!(prompt.contains("No proposal changed a file"));
   respond(&name, "ANSWER\nCombined the independent analyses without changing files.");return;
  }
  assert!(prompt.contains("For questions or analysis, inspect and answer without editing"));
  if name == "codex" {
   respond(&name, "ANSWER\nRead the project.ANSWER\nInspected the project without changing files.");return;
  }
  respond(&name, "ANSWER\nInspected the project without changing files.");return;
 }
 if prompt.contains("<request>BROADCAST_WAIT</request>") {
  if prompt.contains("Three or fewer agents independently attempted") {
   respond(&name, "ANSWER\nCombined the completed proposals.");return;
  }
  if name == "grok" { std::thread::sleep(Duration::from_millis(3000)); }
  respond(&name, "ANSWER\nFinished the independent proposal.");return;
 }
 if prompt.contains("<request>BROADCAST_CONFLICT</request>") {
  if prompt.contains("Three or fewer agents independently attempted") {
   fs::write("broadcast-edit.txt", "main integrated proposal").unwrap();
   respond(&name, "IMPLEMENTED\nPrepared an integrated file.");return;
  }
  let gate = fs::read_to_string("fixture-gate-path.txt").unwrap();
  fs::write(std::path::Path::new(&gate).join(format!("broadcast-{name}-started.txt")), "started").unwrap();
  for _ in 0..200 { if std::path::Path::new(&gate).join("release-broadcast.txt").exists() { break; } std::thread::sleep(Duration::from_millis(50)); }
  fs::write("broadcast-edit.txt", format!("proposal by {name}")).unwrap();
  respond(&name, "IMPLEMENTED\nPrepared a proposal.");return;
 }
 if prompt.contains("<request>EVIDENCE_RANGE</request>") && name=="claude" && prompt.contains("For inspection or questions") {
  fs::write("evidence-target.txt", "line one\nline two\n").unwrap();respond(&name,"IMPLEMENTED\nUpdated evidence-target.txt.");return;
 }
 if prompt.contains("<request>MEASURE_EVIDENCE</request>") && name=="claude" && prompt.contains("For inspection or questions") {
  assert!(prompt.contains("<history></history>"));
  fs::write("measure.txt", "after\n".repeat(250)).unwrap();respond(&name,"IMPLEMENTED\nUpdated measure.txt.");return;
 }
 if prompt.contains("<request>MEASURE_EVIDENCE</request>") && (prompt.contains("Compare all opinions") || prompt.contains("Write one final")) {
  assert!(prompt.contains("Do not read files or run tools/tests again"));
  assert!(prompt.contains("measure.txt"), "Keep observed changed paths in downstream evidence");
  assert!(!prompt.contains("<working_tree_evidence>"), "Do not append a second full patch in the compact final report");
 }
 if prompt.contains("<request>EVIDENCE_RANGE</request>") && name=="codex" && prompt.contains("Independently evaluate") {
  respond(&name,"NEED_EVIDENCE {\"path\":\"evidence-target.txt\",\"start_line\":2,\"end_line\":2}");return;
 }
 if prompt.contains("<original_request>EVIDENCE_RANGE</original_request>") && name=="codex" {
  assert!(prompt.contains("2: line two"));assert!(!prompt.contains("1: line one"));respond(&name,"PASS\nChecked evidence-target.txt:2 after the bounded evidence request.");return;
 }
 if prompt.contains("<request>SMOOTH_PROGRESS</request>")&&prompt.contains("Independently evaluate")&&name=="grok" {
  fs::write("slow-review-started.txt","waiting").unwrap();
  for _ in 0..300 {if std::path::Path::new("release-slow-review.txt").exists(){break;}std::thread::sleep(Duration::from_millis(50));}
 }
 if prompt.contains("FAIL_GROK_REVIEW")&&name=="grok" {eprintln!("Fixture authentication required");std::process::exit(3);}
 if name=="codex" && prompt.contains("CHECK_FILE_CHANGES") && prompt.contains("Independently evaluate") {
  assert!(prompt.contains("-before this run\n+needs correction"));
  assert!(!prompt.contains("untouched-dirty.txt"));
 }
 if name=="codex" && prompt.contains("CHECK_FOLDER_CHANGES") && prompt.contains("Independently evaluate") {
  assert!(prompt.contains("Project-folder (supported text files only)"));
  assert!(prompt.contains("-before this run\n+needs correction"));
  assert!(!prompt.contains("excluded-fixture-content"));
 }
 if prompt.contains("FAIL_GROK_REVIEW") && prompt.contains("Write one final") {
  assert!(prompt.contains(r#""lead":"Claude Code""#));
  assert!(prompt.contains(r#""assigned_reviewers":["Codex","Grok"]"#));
  assert!(prompt.contains(r#""reviewers_who_responded":["Codex"]"#));
 }
 let default="ANSWER\\n## Fixture result\\nChecked the project. No files changed. See [main.rs](main.rs:2).\\n\\n| File | Result |\\n| --- | --- |\\n| main.rs | checked |\\n| app.tsx | checked |\\n";
 let detailed_review=if prompt.contains("<request>SMOOTH_PROGRESS</request>")&&prompt.contains("Independently evaluate")&&name=="codex" {format!("PASS\\n## Fast review\\n{}", "A confirmed observation with supporting evidence.\\n\\n".repeat(80))}else{String::new()};
 let result=if prompt.contains("<request>CHECK_CODEX_PROFILES</request>") && name == "codex" {
  if extra_codex {"ANSWER\\nExtra Codex profile checked the project."} else {"ANSWER\\nDefault Codex checked the project."}
 }else if prompt.contains("<request>COMPACT_REPORT_FIXTURE ") && prompt.contains("Write one final") {
  assert!(prompt.contains("first Markdown paragraph"));
  "The status changed to ready.\\n\\n**Verification:** The reviewer checked the file."
 }else if !detailed_review.is_empty(){detailed_review.as_str()}
 else if prompt.contains("<request>ASK_FOR_DIRECTION</request>")&&name=="claude"&&prompt.contains("For inspection or questions") {"QUESTION\\nShould this use SQLite or PostgreSQL?"}
 else if prompt.contains("IMPLEMENT_REVIEW_FIX")&&name=="claude"&&!prompt.contains("Do not change files")&&!prompt.contains("Write one final") {
   if prompt.contains("one bounded correction pass"){fs::write("fixture-implementation.txt","corrected").unwrap();"IMPLEMENTED\\nFixed the confirmed issue."}else if prompt.contains("For inspection or questions"){
    fs::write("fixture-implementation.txt","needs correction").unwrap();
    if prompt.contains("CHECK_FILE_CHANGES") {
     fs::write("created-by-run.txt", "new file\n").unwrap();
     fs::write("ignored.log", "ignored output\n").unwrap();
     fs::remove_file("removed-by-run.txt").unwrap();
    }
    if prompt.contains("CHECK_FOLDER_CHANGES") {
     fs::write("created-by-run.txt", "new file\n").unwrap();
     fs::remove_file("removed-by-run.txt").unwrap();
     for file in [".env", "auth.json", "node_modules/generated.js", "references/notes.md"] {
      fs::write(file, "excluded-fixture-content\n").unwrap();
     }
    }
    "IMPLEMENTED\\nInitial implementation ready."
   }else{default}
 }else if prompt.contains("IMPLEMENT_REVIEW_FIX")&&prompt.contains("Independently evaluate"){"FIX_REQUIRED\\nThe fixture implementation needs correction."}else if prompt.contains("Re-check the correction pass"){"PASS\\nCorrection verified."}else{default};
 match name.as_str(){
  "codex"=>{println!("{{\"type\":\"item.completed\",\"item\":{{\"type\":\"agent_message\",\"text\":\"{result}\"}}}}");println!("{{\"type\":\"turn.completed\",\"usage\":{{\"input_tokens\":10,\"output_tokens\":3}}}}");},
  "claude"=>println!("{{\"type\":\"result\",\"result\":\"{result}\",\"usage\":{{\"input_tokens\":11,\"output_tokens\":4}}}}"),
  "grok"=>{println!("{{\"type\":\"text\",\"data\":\"{result}\"}}");println!("{{\"type\":\"end\",\"usage\":{{\"input_tokens\":12,\"output_tokens\":5}}}}");},
  "agy"=>{println!("{{\"event\":\"step_update\",\"step_update\":{{\"step_type\":\"agent_response\",\"text_delta\":\"{result}\"}}}}");println!("{{\"event\":\"result\",\"result\":{{\"status\":\"SUCCESS\",\"response\":\"\",\"usage\":{{\"input_tokens\":13,\"output_tokens\":6}}}}}}");},
  "gemini"=>{println!("{{\"type\":\"message\",\"role\":\"assistant\",\"content\":\"{result}\"}}");println!("{{\"type\":\"result\",\"status\":\"success\",\"stats\":{{\"input_tokens\":14,\"output_tokens\":7}}}}");},
  _=>println!("{result}"),
 }
}
fn respond(name: &str, text: &str) {
 let text=text.replace('\\',"\\\\").replace('"',"\\\"").replace('\n',"\\n");
 match name {
  "claude" => println!(r#"{{"type":"result","result":"{text}","usage":{{"input_tokens":11,"output_tokens":4}}}}"#),
  "codex" => {println!(r#"{{"type":"item.completed","item":{{"type":"agent_message","text":"{text}"}}}}"#);println!(r#"{{"type":"turn.completed","usage":{{"input_tokens":10,"output_tokens":3}}}}"#);},
  "grok" => println!(r#"{{"type":"text","data":"{text}"}}"#),
  _ => panic!("unexpected delegation fixture provider"),
 }
}
