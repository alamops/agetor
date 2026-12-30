// Each new migration: create NNN_name.sql, then add a line below.
// The file order here is the apply order — never reorder, never edit applied migrations.
import m001 from "./001_init.sql" with { type: "text" };
import m002 from "./002_worktree.sql" with { type: "text" };
import m003 from "./003_base_ref.sql" with { type: "text" };
import m004 from "./004_mode_model.sql" with { type: "text" };
import m005 from "./005_projects.sql" with { type: "text" };
import m006 from "./006_attachments.sql" with { type: "text" };
import m007 from "./007_effort.sql" with { type: "text" };
import m008 from "./008_tmux_session.sql" with { type: "text" };
import m009 from "./009_claude_session_id.sql" with { type: "text" };
import m010 from "./010_approval_rules.sql" with { type: "text" };
import m011 from "./011_preferences.sql" with { type: "text" };
import m012 from "./012_task_references.sql" with { type: "text" };
import m013 from "./013_harnesses.sql" with { type: "text" };
import m014 from "./014_harness_enabled.sql" with { type: "text" };
import m015 from "./015_default_model_effort.sql" with { type: "text" };
import m016 from "./016_disable_codex.sql" with { type: "text" };
import m017 from "./017_drop_approval_rules.sql" with { type: "text" };
import m018 from "./018_run_events_dedup.sql" with { type: "text" };
import m019 from "./019_archived_at.sql" with { type: "text" };
import m020 from "./020_task_type.sql" with { type: "text" };
import m021 from "./021_codex_session_id.sql" with { type: "text" };
import m022 from "./022_subagents.sql" with { type: "text" };
import m023 from "./023_run_origin.sql" with { type: "text" };
import m024 from "./024_reseed_harness_builtins.sql" with { type: "text" };
import m025 from "./025_task_backlog.sql" with { type: "text" };
// Appends after main's 022–025 (this branch originally used 024, renumbered on
// merge to avoid the clash with 024_reseed_harness_builtins).
import m026 from "./026_project_branch_config.sql" with { type: "text" };
import m027 from "./027_subagent_tool_use_id.sql" with { type: "text" };
import m028 from "./028_branch_source.sql" with { type: "text" };
// This branch originally used 028 for task_draft; renumbered to 029 on merge
// to avoid the clash with main's 028_branch_source (same as 026 above).
import m029 from "./029_task_draft.sql" with { type: "text" };
import m030 from "./030_runs_task_id_index.sql" with { type: "text" };
// This branch originally used 030 for task_pr_url; renumbered to 031 on merge
// to avoid the clash with main's 030_runs_task_id_index (same as 026/029 above).
import m031 from "./031_task_pr_url.sql" with { type: "text" };
// The cursor branch originally used 024/025; renumbered to 032/033 on merge to
// avoid the clash with 024_reseed_harness_builtins/025_task_backlog (same as
// 026/029/031 above).
import m032 from "./032_cursor_harness.sql" with { type: "text" };
import m033 from "./033_cursor_session_id.sql" with { type: "text" };
import m034 from "./034_task_fast.sql" with { type: "text" };
import m035 from "./035_task_max_mode.sql" with { type: "text" };
// The gemini branch originally used 032/033/034; renumbered to 036/037/038 on
// merge to avoid the clash with the cursor branch's 032-035 above (same
// renumber-with-alias pattern).
import m036 from "./036_gemini_session_id.sql" with { type: "text" };
import m037 from "./037_harness_kind_gemini.sql" with { type: "text" };
import m038 from "./038_reseed_harness_builtins_2.sql" with { type: "text" };
// This branch used 035 then 036 for run_events_user_history across two
// main-merges (max-mode took 035, gemini took 036); renumbered to 039 with
// both prior ids as aliases (same renumber-with-alias pattern).
import m039 from "./039_run_events_user_history.sql" with { type: "text" };
import m040 from "./040_saved_prompts.sql" with { type: "text" };
import m041 from "./041_task_plans.sql" with { type: "text" };
import m042 from "./042_subagents_running_idx.sql" with { type: "text" };
import m043 from "./043_harness_usage.sql" with { type: "text" };
import m044 from "./044_todo_progress.sql" with { type: "text" };
import m045 from "./045_unread_watermarks.sql" with { type: "text" };
import m046 from "./046_fx_harness.sql" with { type: "text" };
import m047 from "./047_fx_session_id.sql" with { type: "text" };
import m048 from "./048_issue_url.sql" with { type: "text" };
import m049 from "./049_retire_gemini_3_pro_preview.sql" with { type: "text" };
import m050 from "./050_sent_files.sql" with { type: "text" };
import m051 from "./051_fx_recovery.sql" with { type: "text" };
import m052 from "./052_agent_profiles.sql" with { type: "text" };
import m053 from "./053_task_agent_profile.sql" with { type: "text" };
// Authored as 040_account_usage on the multi-account-discovery branch
// (pre-upstream-sync numbering); renumbered to 054 on port, original id kept
// as an alias (same renumber-with-alias pattern used throughout this file).
import m054 from "./054_account_usage.sql" with { type: "text" };
import m055 from "./055_normalize_cursor_grok_4_7.sql" with { type: "text" };
import m056 from "./056_normalize_cursor_opus_5_5.sql" with { type: "text" };
// Pipelines landed on a branch as 056/057 while `main` took 056 for the
// cursor Opus 5.5 normalization — renumbered to 057/058 on merge, original
// ids kept as aliases (same renumber-with-alias pattern as 054 above).
import m057 from "./057_pipelines.sql" with { type: "text" };
import m058 from "./058_task_pipeline.sql" with { type: "text" };
import m059 from "./059_task_pipeline_id_index.sql" with { type: "text" };
// Cursor Sonnet 5.5 normalization was written on its branch as 057 while
// `main` took 057–059 for pipelines — renumbered to 060 on rebase, original
// id kept as an alias (same renumber-with-alias pattern as 054/057/058).
import m060 from "./060_normalize_cursor_sonnet_5_5.sql" with { type: "text" };
import m061 from "./061_antigravity_harness.sql" with { type: "text" };
import m062 from "./062_normalize_cursor_haiku_5_5.sql" with { type: "text" };
import m063 from "./063_task_checkout_branch.sql" with { type: "text" };
// The Gemini 4 Argon migrations were written on their branch as 063–065 while
// `main` took 063 for the task checkout branch — renumbered to 064–066 on
// merge, original ids kept as aliases (same renumber-with-alias pattern as
// 054/057/058/060).
import m064 from "./064_normalize_cursor_gemini_4_argon.sql" with { type: "text" };
import m065 from "./065_antigravity_effort_in_model_id.sql" with { type: "text" };
import m066 from "./066_retire_gemini_3_7_and_3_5_flash.sql" with { type: "text" };
import m067 from "./067_retention_swept_tasks.sql" with { type: "text" };
import m068 from "./068_imported_claude_session.sql" with { type: "text" };
import m069 from "./069_imported_claude_session_unique.sql" with { type: "text" };
import m070 from "./070_imported_claude_session_backfill.sql" with { type: "text" };
import m071 from "./071_claude_session_seen.sql" with { type: "text" };
import m072 from "./072_task_speed.sql" with { type: "text" };
import m073 from "./073_harness_profile_mcp_servers.sql" with { type: "text" };
import m074 from "./074_retire_fx_models.sql" with { type: "text" };
import m075 from "./075_retire_codex_gpt_5_5.sql" with { type: "text" };
import m076 from "./076_normalize_cursor_new_families.sql" with { type: "text" };
import m077 from "./077_copilot_harness.sql" with { type: "text" };
import m078 from "./078_opencode_harness.sql" with { type: "text" };
import m079 from "./079_opencode_task_fields.sql" with { type: "text" };
import m080 from "./080_harness_auto_enabled.sql" with { type: "text" };
import m081 from "./081_cursor_asks.sql" with { type: "text" };
import m082 from "./082_opencode_child_bookkeeping.sql" with { type: "text" };
import m083 from "./083_opencode_watch_tombstones.sql" with { type: "text" };
import m084 from "./084_harness_stacks.sql" with { type: "text" };
import m085 from "./085_harness_stack_members_no_harness_fk.sql" with { type: "text" };
// Authored as 084 on its own branch; main's harness-stacks migrations took
// 084/085 first, so this one landed as 086 on merge.
import m086 from "./086_normalize_cursor_fable_5_2.sql" with { type: "text" };
import m087 from "./087_harness_stacks_fix_round.sql" with { type: "text" };
import m088 from "./088_harness_orphaned_copies.sql" with { type: "text" };
import m089 from "./089_harness_mirror_sources.sql" with { type: "text" };
import m090 from "./090_harness_mirror_backup_folder.sql" with { type: "text" };
// Authored as 087 on its own branch; main's harness-stacks fix round took
// 087-090 first, so this one landed as 091 on merge (original id kept as an
// alias so a dev DB that already applied it is not re-migrated).
import m091 from "./091_task_repositories.sql" with { type: "text" };
import m092 from "./092_task_base_branch_and_prs.sql" with { type: "text" };
import m093 from "./093_task_revs.sql" with { type: "text" };
import m094 from "./094_normalize_antigravity_efforts.sql" with { type: "text" };
// The Companion migrations were authored as 094-096 on their branch; main took
// 094 for the Antigravity effort normalization first, so they landed as
// 095-097 on merge (original ids kept as aliases so a dev DB that already
// applied them is not re-migrated).
import m095 from "./095_remote_devices.sql" with { type: "text" };
import m096 from "./096_remote_audit.sql" with { type: "text" };
import m097 from "./097_remote_idempotency.sql" with { type: "text" };
import m098 from "./098_antigravity_acp.sql" with { type: "text" };
import m099 from "./099_pipeline_helpers.sql" with { type: "text" };
import m100 from "./100_agent_host.sql" with { type: "text" };
import m101 from "./101_queued_inputs.sql" with { type: "text" };
import m102 from "./102_trusted_repositories.sql" with { type: "text" };
import m103 from "./103_trusted_repositories_not_imported.sql" with { type: "text" };
import m104 from "./104_message_authorship.sql" with { type: "text" };
import m105 from "./105_rovo_harness.sql" with { type: "text" };
import m106 from "./106_claude_ext.sql" with { type: "text" };
import m107 from "./107_claude_mcp_approvals_by_definition.sql" with { type: "text" };
import m108 from "./108_crews.sql" with { type: "text" };
import m109 from "./109_purpose.sql" with { type: "text" };
import m110 from "./110_crew_tasks.sql" with { type: "text" };
import m111 from "./111_crew_lead.sql" with { type: "text" };
import m112 from "./112_crew_work.sql" with { type: "text" };
import m113 from "./113_crew_notes.sql" with { type: "text" };
import m114 from "./114_crew_lead_next.sql" with { type: "text" };
import m115 from "./115_crew_lead_off.sql" with { type: "text" };
import m116 from "./116_crew_run.sql" with { type: "text" };
import m117 from "./117_crew_actions.sql" with { type: "text" };
import m118 from "./118_crew_custom_pipelines.sql" with { type: "text" };
import m119 from "./119_crew_git.sql" with { type: "text" };
import m120 from "./120_crew_follow.sql" with { type: "text" };
import m121 from "./121_browser.sql" with { type: "text" };
import m122 from "./122_browser_profiles.sql" with { type: "text" };
import m123 from "./123_browser_agents.sql" with { type: "text" };
import m124 from "./124_agent_browser_off.sql" with { type: "text" };
import m125 from "./125_page_comments.sql" with { type: "text" };
import m126 from "./126_devices.sql" with { type: "text" };
import m127 from "./127_connections.sql" with { type: "text" };


import type { Migration } from "../migrate.ts";

export const migrations: Migration[] = [
  { id: "001_init", sql: m001 },
  { id: "002_worktree", sql: m002 },
  { id: "003_base_ref", sql: m003 },
  { id: "004_mode_model", sql: m004 },
  { id: "005_projects", sql: m005 },
  { id: "006_attachments", sql: m006 },
  { id: "007_effort", sql: m007 },
  { id: "008_tmux_session", sql: m008 },
  { id: "009_claude_session_id", sql: m009 },
  { id: "010_approval_rules", sql: m010 },
  { id: "011_preferences", sql: m011 },
  { id: "012_task_references", sql: m012 },
  { id: "013_harnesses", sql: m013 },
  { id: "014_harness_enabled", sql: m014 },
  { id: "015_default_model_effort", sql: m015 },
  { id: "016_disable_codex", sql: m016 },
  { id: "017_drop_approval_rules", sql: m017 },
  { id: "018_run_events_dedup", sql: m018 },
  { id: "019_archived_at", sql: m019 },
  { id: "020_task_type", sql: m020 },
  { id: "021_codex_session_id", sql: m021 },
  { id: "022_subagents", sql: m022 },
  { id: "023_run_origin", sql: m023 },
  { id: "024_reseed_harness_builtins", sql: m024 },
  { id: "025_task_backlog", sql: m025 },
  { id: "026_project_branch_config", sql: m026, aliases: ["024_project_branch_config"] },
  { id: "027_subagent_tool_use_id", sql: m027 },
  { id: "028_branch_source", sql: m028 },
  { id: "029_task_draft", sql: m029, aliases: ["028_task_draft"] },
  { id: "030_runs_task_id_index", sql: m030 },
  { id: "031_task_pr_url", sql: m031, aliases: ["030_task_pr_url"] },
  { id: "032_cursor_harness", sql: m032, aliases: ["024_cursor_harness"] },
  { id: "033_cursor_session_id", sql: m033, aliases: ["025_cursor_session_id"] },
  { id: "034_task_fast", sql: m034 },
  { id: "035_task_max_mode", sql: m035 },
  { id: "036_gemini_session_id", sql: m036, aliases: ["032_gemini_session_id"] },
  { id: "037_harness_kind_gemini", sql: m037, aliases: ["033_harness_kind_gemini"] },
  { id: "038_reseed_harness_builtins_2", sql: m038, aliases: ["034_reseed_harness_builtins_2"] },
  { id: "039_run_events_user_history", sql: m039, aliases: ["035_run_events_user_history", "036_run_events_user_history"] },
  { id: "040_saved_prompts", sql: m040 },
  { id: "041_task_plans", sql: m041 },
  { id: "042_subagents_running_idx", sql: m042 },
  { id: "043_harness_usage", sql: m043, aliases: ["042_harness_usage"] },
  { id: "044_todo_progress", sql: m044 },
  { id: "045_unread_watermarks", sql: m045 },
  // fx's two migrations were authored as 045/046 on their branch while main
  // claimed 045 for the unread watermarks; renumbered on merge (house rule:
  // whoever merges second renumbers) with the original ids kept as aliases
  // so a dev DB that already applied them is not re-migrated.
  { id: "046_fx_harness", sql: m046, aliases: ["045_fx_harness"] },
  { id: "047_fx_session_id", sql: m047, aliases: ["046_fx_session_id"] },
  { id: "048_issue_url", sql: m048 },
  { id: "049_retire_gemini_3_pro_preview", sql: m049 },
  { id: "050_sent_files", sql: m050 },
  { id: "051_fx_recovery", sql: m051 },
  { id: "052_agent_profiles", sql: m052 },
  { id: "053_task_agent_profile", sql: m053 },
  { id: "054_account_usage", sql: m054, aliases: ["040_account_usage"] },
  { id: "055_normalize_cursor_grok_4_7", sql: m055 },
  { id: "056_normalize_cursor_opus_5_5", sql: m056 },
  { id: "057_pipelines", sql: m057, aliases: ["056_pipelines"] },
  { id: "058_task_pipeline", sql: m058, aliases: ["057_task_pipeline"] },
  { id: "059_task_pipeline_id_index", sql: m059 },
  { id: "060_normalize_cursor_sonnet_5_5", sql: m060, aliases: ["057_normalize_cursor_sonnet_5_5"] },
  { id: "061_antigravity_harness", sql: m061 },
  { id: "062_normalize_cursor_haiku_5_5", sql: m062 },
  { id: "063_task_checkout_branch", sql: m063 },
  { id: "064_normalize_cursor_gemini_4_argon", sql: m064, aliases: ["063_normalize_cursor_gemini_4_argon"] },
  { id: "065_antigravity_effort_in_model_id", sql: m065, aliases: ["064_antigravity_effort_in_model_id"] },
  { id: "066_retire_gemini_3_7_and_3_5_flash", sql: m066, aliases: ["065_retire_gemini_3_7_and_3_5_flash"] },
  { id: "067_retention_swept_tasks", sql: m067 },
  { id: "068_imported_claude_session", sql: m068 },
  { id: "069_imported_claude_session_unique", sql: m069 },
  { id: "070_imported_claude_session_backfill", sql: m070 },
  { id: "071_claude_session_seen", sql: m071 },
  { id: "072_task_speed", sql: m072 },
  { id: "073_harness_profile_mcp_servers", sql: m073 },
  { id: "074_retire_fx_models", sql: m074 },
  { id: "075_retire_codex_gpt_5_5", sql: m075 },
  { id: "076_normalize_cursor_new_families", sql: m076 },
  // The Copilot harness was authored as 075 on its branch while main claimed
  // 075/076 for the codex gpt-5.5 retirement and the new Cursor families;
  // renumbered on merge (house rule: whoever merges second renumbers) with the
  // original id kept as an alias so a dev DB that already applied it is not
  // re-migrated.
  { id: "077_copilot_harness", sql: m077, aliases: ["075_copilot_harness"] },
  // The OpenCode migrations were authored as 077-079 while Copilot's branch
  // was still planning 075/076; main then merged Copilot as 077, so they were
  // renumbered to 078-080 on merge. The original ids stay as aliases so a dev
  // DB that already applied them is not re-migrated.
  { id: "078_opencode_harness", sql: m078, aliases: ["077_opencode_harness"] },
  { id: "079_opencode_task_fields", sql: m079, aliases: ["078_opencode_task_fields"] },
  { id: "080_harness_auto_enabled", sql: m080, aliases: ["079_harness_auto_enabled"] },
  { id: "081_cursor_asks", sql: m081 },
  { id: "082_opencode_child_bookkeeping", sql: m082 },
  { id: "083_opencode_watch_tombstones", sql: m083 },
  { id: "084_harness_stacks", sql: m084 },
  { id: "085_harness_stack_members_no_harness_fk", sql: m085 },
  { id: "086_normalize_cursor_fable_5_2", sql: m086 },
  { id: "087_harness_stacks_fix_round", sql: m087 },
  { id: "088_harness_orphaned_copies", sql: m088 },
  { id: "089_harness_mirror_sources", sql: m089 },
  { id: "090_harness_mirror_backup_folder", sql: m090 },
  { id: "091_task_repositories", sql: m091, aliases: ["087_task_repositories"] },
  { id: "092_task_base_branch_and_prs", sql: m092 },
  { id: "093_task_revs", sql: m093 },
  { id: "094_normalize_antigravity_efforts", sql: m094 },
  { id: "095_remote_devices", sql: m095, aliases: ["094_remote_devices"] },
  { id: "096_remote_audit", sql: m096, aliases: ["095_remote_audit"] },
  { id: "097_remote_idempotency", sql: m097, aliases: ["096_remote_idempotency"] },
  // Authored as 095 on the Antigravity ACP branch; main took 095-097 for the
  // Companion first, so it landed as 098 (the old id kept as an alias).
  { id: "098_antigravity_acp", sql: m098, aliases: ["095_antigravity_acp"] },
  { id: "099_pipeline_helpers", sql: m099 },
  { id: "100_agent_host", sql: m100 },
  { id: "101_queued_inputs", sql: m101 },
  { id: "102_trusted_repositories", sql: m102 },
  { id: "103_trusted_repositories_not_imported", sql: m103 },
  { id: "104_message_authorship", sql: m104 },
  { id: "105_rovo_harness", sql: m105 },
  // Authored as 105 and 106 on their own branch, before main's 105.
  { id: "106_claude_ext", sql: m106, aliases: ["105_claude_ext"] },
  { id: "107_claude_mcp_approvals_by_definition", sql: m107, aliases: ["106_claude_mcp_approvals_by_definition"] },
  { id: "108_crews", sql: m108 },
  { id: "109_purpose", sql: m109 },
  { id: "110_crew_tasks", sql: m110 },
  { id: "111_crew_lead", sql: m111 },
  { id: "112_crew_work", sql: m112 },
  { id: "113_crew_notes", sql: m113 },
  { id: "114_crew_lead_next", sql: m114 },
  { id: "115_crew_lead_off", sql: m115 },
  { id: "116_crew_run", sql: m116 },
  { id: "117_crew_actions", sql: m117 },
  { id: "118_crew_custom_pipelines", sql: m118 },
  { id: "119_crew_git", sql: m119 },
  { id: "120_crew_follow", sql: m120 },
  { id: "121_browser", sql: m121 },
  { id: "122_browser_profiles", sql: m122 },
  { id: "123_browser_agents", sql: m123 },
  { id: "124_agent_browser_off", sql: m124 },
  { id: "125_page_comments", sql: m125 },
  { id: "126_devices", sql: m126 },
  { id: "127_connections", sql: m127 },
];
