use crate::{
    changes::Capture,
    delegation_workspace::{path_key, Workspace},
    engine::Engine,
    files,
    model::{Job, Settings},
};
use anyhow::{ensure, Context, Result};
use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug)]
struct Incomplete {
    marker: String,
    copy: std::path::PathBuf,
}
impl std::fmt::Display for Incomplete {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Worker reported {}. Partial work was not applied; working copy retained: {}",
            self.marker,
            self.copy.display()
        )
    }
}
impl std::error::Error for Incomplete {}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    action: String,
    summary: String,
    tasks: Vec<Task>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Task {
    agent: String,
    instruction: String,
    files: Vec<String>,
    #[serde(default)]
    depends_on: Option<Vec<usize>>,
}
fn parse(text: &str, settings: &Settings) -> Result<Plan> {
    ensure!(text.len() <= 16000, "Delegation plan exceeds 16 KB.");
    let text = text.trim();
    let text = if text.starts_with("```") {
        text.split_once('\n')
            .and_then(|(_, body)| body.strip_suffix("```"))
            .context("Incomplete plan JSON fence")?
            .trim()
    } else {
        text
    };
    let mut plan: Plan =
        serde_json::from_str(text).context("The lead did not return a valid delegation plan")?;
    ensure!(
        ["delegate", "direct", "answer", "question"].contains(&plan.action.as_str()),
        "Unknown plan action."
    );
    ensure!(
        !plan.summary.trim().is_empty() && plan.summary.len() <= 4000,
        "A bounded plan summary is required."
    );
    ensure!(
        plan.tasks.len() <= 6 && (plan.action == "delegate") == !plan.tasks.is_empty(),
        "Delegation needs 1–6 tasks; other actions must have no tasks."
    );
    for i in 0..plan.tasks.len() {
        let task = &plan.tasks[i];
        ensure!(
            settings.workers.contains(&task.agent)
                && settings.coder.as_ref() != Some(&task.agent)
                && !settings.reviewers.contains(&task.agent),
            "Plan assigns an unselected worker."
        );
        ensure!(
            !task.instruction.trim().is_empty() && task.instruction.len() <= 2000,
            "Task instruction must contain 1–2000 bytes."
        );
        files::planned_paths(settings, &task.files)?;
        let mut deps = task.depends_on.clone().unwrap_or_else(|| (1..=i).collect());
        ensure!(
            deps.len() <= 6 && deps.iter().all(|d| *d > 0 && *d <= i),
            "Dependencies must name earlier task numbers (no cycles or forward references)."
        );
        let keys: Vec<_> = task.files.iter().map(|p| path_key(p)).collect();
        ensure!(
            keys.iter().collect::<std::collections::BTreeSet<_>>().len() == keys.len(),
            "Duplicate task file paths"
        );
        for (earlier, previous) in plan.tasks[..i].iter().enumerate() {
            if task.agent == previous.agent
                || previous.files.iter().any(|p| {
                    keys.iter().any(|key| {
                        key == &path_key(p)
                            || key.starts_with(&format!("{}/", path_key(p)))
                            || path_key(p).starts_with(&format!("{key}/"))
                    })
                })
            {
                deps.push(earlier + 1);
            }
        }
        deps.sort_unstable();
        deps.dedup();
        plan.tasks[i].depends_on = Some(deps);
    }
    Ok(plan)
}

impl Engine {
    pub(crate) async fn delegated_work(
        self: &Arc<Self>,
        job: &Job,
        s: &Settings,
        context: &str,
        before: Option<&Arc<Capture>>,
        cancel: CancellationToken,
    ) -> Result<String> {
        let lead = s.coder.as_ref().context("Delegation requires a lead")?;
        self.workflow(job, "plan", &[lead.clone()]);
        let roster = s
            .workers
            .iter()
            .map(|a| json!({"id": a, "name": s.agent_label(a)}))
            .collect::<Vec<_>>();
        let prompt = format!("{context}\n<delegation_planner>Inspect scope and size without modifying files or launching other agents. Agent Council executes your validated tasks directly; never use Orca, shell CLI delegation or recursive workers. Preserve the underlying user objective across follow-ups; changing the execution method does not authorize a different demonstration. Honor an explicitly named worker. Choose direct for small work you should implement yourself; answer for analysis/questions (put the full answer in summary), question for a required clarification, or delegate for implementation tasks. Return ONLY JSON: {{\"action\":\"delegate|direct|answer|question\",\"summary\":\"reason and acceptance criteria\",\"tasks\":[{{\"agent\":\"selected worker ID\",\"instruction\":\"bounded work and checks\",\"files\":[\"project/relative/file\"],\"depends_on\":[]}}]}}. Non-delegate actions have empty tasks. Maximum 6 tasks, 20 files per task. Only files inside the selected project; no private, hidden, generated, reference or symlink paths. Task numbers are 1-based. Supply depends_on explicitly: [] for independent work, or earlier task numbers whose output this task reads or needs (including review after implementation). Missing depends_on conservatively waits for all earlier tasks. Up to two independent tasks run concurrently in separate bounded working copies; overlapping file assignments and repeated worker accounts are automatically serialized. Place independent tasks next to each other in plan order. Divide implementation into non-overlapping files when practical. Never parallelize a check of unfinished implementation. Do not invent a new task to replace the original request.\n<available_workers>{}</available_workers></delegation_planner>", json!(roster));
        let raw = self
            .call(
                job,
                s,
                lead,
                &prompt,
                "plan",
                "Planning",
                false,
                cancel.clone(),
            )
            .await?;
        let plan = parse(&raw, s)?;
        self.event(
            job,
            lead,
            "delegation_plan",
            &plan.summary,
            "plan",
            json!(plan),
        );
        let mut outline = plan.summary.clone();
        for (i, task) in plan.tasks.iter().enumerate() {
            outline.push_str(&format!(
                "\n\n{}. **{}** — {}\n{}",
                i + 1,
                s.agent_label(&task.agent),
                task.files.join(", "),
                task.instruction
            ));
        }
        self.message(job, lead, &outline, "plan")?;
        match plan.action.as_str() {
            "answer" => return Ok(format!("ANSWER\n{}", plan.summary)),
            "question" => return Ok(format!("QUESTION\n{}", plan.summary)),
            "direct" => {
                self.workflow(job, "work", &[lead.clone()]);
                let prompt = format!("{context}\n<plan>{}</plan>\nExecute the original requested changes and relevant checks yourself. Do not launch other agents. Preserve unrelated changes. Start with IMPLEMENTED, ANSWER or QUESTION on its own line and report changed files and actual checks.", plan.summary);
                return self
                    .call(job, s, lead, &prompt, "work", "Working", true, cancel)
                    .await;
            }
            _ => {}
        }
        let mut reports = String::new();
        let mut failed = false;
        let mut merged = vec![false; plan.tasks.len()];
        self.workflow(
            job,
            "delegation",
            &plan
                .tasks
                .iter()
                .map(|t| t.agent.clone())
                .collect::<Vec<_>>(),
        );
        while merged.iter().any(|done| !done) && !failed {
            ensure!(!cancel.is_cancelled(), "Cancelled");
            let ready: Vec<_> = plan
                .tasks
                .iter()
                .enumerate()
                .filter(|(i, _)| !merged[*i])
                .take_while(|(_, task)| {
                    task.depends_on
                        .as_ref()
                        .unwrap()
                        .iter()
                        .all(|d| merged[d - 1])
                })
                .take(2)
                .map(|(i, t)| (i, t.clone()))
                .collect();
            ensure!(!ready.is_empty(), "No runnable delegation task");
            let wave_cancel = cancel.child_token();
            let mut pending = FuturesUnordered::new();
            for (i, task) in ready {
                let engine = self.clone();
                let token = wave_cancel.clone();
                let user_cancel = cancel.clone();
                let earlier = super::engine::clip(&reports, 3000);
                pending.push(async move {
                    let stage = format!("delegate:{}", i + 1);
                    let outcome = async {
                        files::planned_paths(s, &task.files)?;
                        let settings = s.clone();
                        let workspace = tokio::task::spawn_blocking(move || Workspace::create(&settings)).await??;
                        ensure!(!token.is_cancelled(), "Cancelled");
                        let runtime = workspace.test_runtime(s);
                        let prompt = format!("{context}\n<delegated_task>{}</delegated_task>\n<assigned_files>{}</assigned_files>\n<earlier_results>{earlier}</earlier_results>\nYou are an implementation worker assigned by {}. Your current directory is a separate project working copy, including existing uncommitted files. Work ONLY in this current directory and only on assigned files; never locate or modify the original project. Hidden/generated/private files, references, Git metadata and dependency installations are excluded. If required context or dependencies are missing, report BLOCKED rather than inventing passing checks. Do not delegate or launch other agents. This working copy is not a security sandbox; the selected permission policy still applies. Start with IMPLEMENTED for completed changes or COMPLETED for verification, or BLOCKED/QUESTION if incomplete. Report actual changes and checks.", task.instruction, task.files.join("\n"), s.agent_label(lead));
                        let prompt = format!("{prompt}\n<test_runtime>{runtime}</test_runtime>\nUse any discovered test interpreter only as a read-only dependency. The work and import/test target remains this working copy; do not run the original project's tests by absolute path.");
                        let report = engine.call_in(job, s, &task.agent, &prompt, &stage, "Working", true, token.clone(), &workspace.root).await.map_err(|error| {
                            if !user_cancel.is_cancelled() { workspace.retain(); }
                            error.context(format!("Local working copy{}: {}", if user_cancel.is_cancelled() { " (cancelled; cleanup requested)" } else { " retained" }, workspace.root.display()))
                        })?;
                        engine.message(job, &task.agent, &report, &stage)?;
                        if matches!(report.lines().next().unwrap_or("").trim().trim_matches('*'), "BLOCKED" | "QUESTION") {
                            workspace.retain();
                            return Err(Incomplete { marker: report.lines().next().unwrap_or("").trim().trim_matches('*').into(), copy: workspace.root.clone() }.into());
                        }
                        Ok::<_, anyhow::Error>((workspace, report))
                    }.await;
                    (i, task, outcome)
                });
            }
            let mut finished = Vec::new();
            let mut failure_cause: Option<(usize, String)> = None;
            while let Some((i, task, outcome)) = pending.next().await {
                if let Err(error) = &outcome {
                    let interrupted = error.root_cause().to_string() == "Cancelled";
                    let reason = if interrupted && failure_cause.is_some() {
                        "peer_failure"
                    } else if interrupted {
                        "cancelled"
                    } else if error.downcast_ref::<Incomplete>().is_some() {
                        "blocked"
                    } else {
                        "failed"
                    };
                    let phase = match reason {
                        "peer_failure" | "cancelled" => "Stopped",
                        "blocked" => "Blocked",
                        _ => "Failed",
                    };
                    let detail = if let Some((cause, agent)) =
                        failure_cause.as_ref().filter(|_| reason == "peer_failure")
                    {
                        format!("Stopped because task {} ({}) could not complete. This worker did not return a final result; its changes were not applied. {error:#}", cause + 1, s.agent_label(agent))
                    } else {
                        format!("{error:#}")
                    };
                    if failure_cause.is_none() && !interrupted {
                        failure_cause = Some((i, task.agent.clone()));
                    }
                    wave_cancel.cancel();
                    failed = true;
                    let stage = format!("delegate:{}", i + 1);
                    if phase != "Failed"
                        || !self
                            .store
                            .snapshot_job_events(&job.id)?
                            .iter()
                            .any(|e| e.stage == stage && e.kind == "phase" && e.text == "Failed")
                    {
                        self.event(
                            job,
                            &task.agent,
                            "phase",
                            phase,
                            &stage,
                            serde_json::Value::Null,
                        );
                    }
                    self.event(
                        job,
                        &task.agent,
                        "error",
                        &detail,
                        &stage,
                        json!({"reason":reason,"cause_task":failure_cause.as_ref().map(|(i,_)| i + 1),"cause_agent":failure_cause.as_ref().map(|(_,a)|a)}),
                    );
                    self.message(job, &task.agent, &detail, "error")?;
                    reports.push_str(&format!("\nTask {} by {} ({reason}): {detail}. Pending tasks stopped; this wave was not applied.\n", i + 1, s.agent_label(&task.agent)));
                }
                finished.push((i, task, outcome));
            }
            ensure!(!cancel.is_cancelled(), "Cancelled");
            // Publish worker reports as they finish, but apply successful waves in plan order.
            finished.sort_by_key(|(i, _, _)| *i);
            for (i, task, outcome) in finished {
                ensure!(!cancel.is_cancelled(), "Cancelled");
                let stage = format!("delegate:{}", i + 1);
                if let Ok((workspace, report)) = outcome {
                    if failed {
                        workspace.retain();
                        reports.push_str(&format!("\nTask {} by {} finished but was not applied after a peer failure. Local working copy: {}\n{}\n", i + 1, s.agent_label(&task.agent), workspace.root.display(), super::engine::clip(&report, 2200)));
                        self.event(
                            job,
                            &task.agent,
                            "phase",
                            "Not applied",
                            &stage,
                            serde_json::Value::Null,
                        );
                        continue;
                    }
                    let settings = s.clone();
                    let paths = task.files.clone();
                    let result =
                        tokio::task::spawn_blocking(move || workspace.merge(&settings, &paths))
                            .await?;
                    match result {
                        Ok(count) => {
                            merged[i] = true;
                            self.event(
                                job,
                                &task.agent,
                                "task_merge",
                                &format!("Applied {count} changed files"),
                                &stage,
                                json!({"task": i + 1, "changed_files": count}),
                            );
                            self.event(
                                job,
                                &task.agent,
                                "phase",
                                "Done",
                                &stage,
                                serde_json::Value::Null,
                            );
                            reports.push_str(&format!(
                                "\nTask {} by {} ({}):\n{}\n",
                                i + 1,
                                s.agent_label(&task.agent),
                                task.files.join(", "),
                                super::engine::clip(&report, 2200)
                            ));
                        }
                        Err(error) => {
                            failed = true;
                            self.event(
                                job,
                                &task.agent,
                                "phase",
                                "Failed",
                                &stage,
                                serde_json::Value::Null,
                            );
                            self.message(job, &task.agent, &error.to_string(), "error")?;
                            self.event(
                                job,
                                &task.agent,
                                "error",
                                &error.to_string(),
                                &stage,
                                serde_json::Value::Null,
                            );
                            reports.push_str(&format!("\nTask {} could not be applied: {error}. Remaining tasks stopped.\n", i + 1));
                        }
                    }
                }
            }
        }
        ensure!(!cancel.is_cancelled(), "Cancelled");
        self.workflow(job, "integration", &[lead.clone()]);
        let changes = Capture::changes(before, s).await.evidence();
        let prompt = format!("{context}\n<delegation_results>{reports}</delegation_results>\n<working_tree_evidence>{changes}</working_tree_evidence>\nIntegrate and verify the original requested result. Attribute work to workers and distinguish your checks from reported checks. Do not call workers again or launch other agents. {} For successful execution start with IMPLEMENTED, ANSWER or QUESTION on its own line. Summarize completed, failed and skipped tasks and the original acceptance criteria; CLI success alone does not prove the requested change happened.",if failed { "A worker could not complete: summarize partial results read-only. Explain the actual operational blocker, which peer was stopped because of it, unapplied/retained copies and the smallest recovery step. For this failed run start with ANSWER and report the blocker; do not label unapplied work IMPLEMENTED. The plan was already accepted: do not ask for a new project goal merely because execution failed. Do not silently substitute your own implementation for the assigned worker or apply retained changes." } else { "Inspect actual files, resolve integration mistakes within scope, and run relevant checks." });
        let report = self
            .call(
                job,
                s,
                lead,
                &prompt,
                "integration",
                "Integrating",
                !failed,
                cancel,
            )
            .await?;
        if failed {
            self.message(job, lead, &report, "integration")?;
            anyhow::bail!(
                "Delegation stopped after a worker failure; inspect partial changes and results."
            );
        }
        Ok(format!("{}\n\nDelegated work:\n{reports}", report))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dependencies_are_bounded_and_overlap_or_reused_accounts_serialize() {
        let root = std::env::temp_dir().join(format!("council-plan-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let s = Settings {
            folder: root.to_string_lossy().into(),
            workers: vec!["grok".into(), "codex".into()],
            ..Settings::default()
        };
        let task = |agent: &str, path: &str, deps: serde_json::Value| json!({"agent":agent,"instruction":"Do assigned work","files":[path],"depends_on":deps});
        let plan = |tasks: Vec<serde_json::Value>| {
            json!({"action":"delegate","summary":"Scope","tasks":tasks}).to_string()
        };
        let independent = plan(vec![
            task("grok", "a.md", json!([])),
            task("codex", "b.md", json!([])),
        ]);
        assert_eq!(
            parse(&independent, &s).unwrap().tasks[1].depends_on,
            Some(vec![])
        );
        for (agent, path) in [("codex", "a.md"), ("grok", "b.md")] {
            let parsed = parse(
                &plan(vec![
                    task("grok", "a.md", json!([])),
                    task(agent, path, json!([])),
                ]),
                &s,
            )
            .unwrap();
            assert_eq!(parsed.tasks[1].depends_on, Some(vec![1]));
        }
        for deps in [json!([0]), json!([1]), json!([2]), json!([99])] {
            assert!(parse(&plan(vec![task("grok", "a.md", deps)]), &s).is_err());
        }
        let mut legacy = task("codex", "b.md", json!([]));
        legacy.as_object_mut().unwrap().remove("depends_on");
        assert_eq!(
            parse(&plan(vec![task("grok", "a.md", json!([])), legacy]), &s)
                .unwrap()
                .tasks[1]
                .depends_on,
            Some(vec![1])
        );
        std::fs::remove_dir(&root).unwrap();
    }
    #[test]
    fn plan_rejects_unselected_workers_and_unsafe_paths() {
        let root = std::env::temp_dir().join(format!("council-plan-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("README.md"), "project\n").unwrap();
        let mut s = Settings::default();
        s.folder = root.to_string_lossy().into();
        s.workers = vec!["grok".into()];
        let plan = |agent: &str, path: &str| {
            json!({"action":"delegate","summary":"Update README","tasks":[{"agent":agent,"instruction":"Update README and check it","files":[path]}]}).to_string()
        };
        assert!(parse(&plan("grok", "README.md"), &s).is_ok());
        for path in [
            "../outside.md",
            "C:/outside.md",
            ".env",
            "node_modules/file.js",
            "auth.json",
            "",
        ] {
            assert!(parse(&plan("grok", path), &s).is_err(), "{path}");
        }
        assert!(parse(&plan("codex", "README.md"), &s).is_err());
        let mut bounded: serde_json::Value =
            serde_json::from_str(&plan("grok", "README.md")).unwrap();
        let task = bounded["tasks"][0].clone();
        bounded["tasks"] = json!(vec![task.clone(); 6]);
        assert!(parse(&bounded.to_string(), &s).is_ok());
        bounded["tasks"] = json!(vec![task.clone(); 7]);
        assert!(parse(&bounded.to_string(), &s).is_err());
        bounded["tasks"] = json!([task]);
        bounded["tasks"][0]["files"] = json!(vec!["README.md"; 21]);
        assert!(parse(&bounded.to_string(), &s).is_err());
        assert!(parse(
            r#"{"action":"answer","summary":"Analysis only","tasks":[]}"#,
            &s
        )
        .is_ok());
        assert!(parse(
            r#"{"action":"delegate","summary":"Missing tasks","tasks":[]}"#,
            &s
        )
        .is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
