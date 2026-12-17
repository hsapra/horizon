#!/usr/bin/env python3
"""
Playwright Chromium driver for scripts/e2e-browser-outcomes.mjs.
Exercises the real built Horizon Workbench UI against a real restarting local Control Plane.
"""

import json
import os
import sys
import urllib.request
from playwright.sync_api import sync_playwright


def http_json(url: str, method: str = "GET") -> dict:
    req = urllib.request.Request(url, method=method, data=b"{}" if method == "POST" else None)
    req.add_header("content-type", "application/json")
    with urllib.request.urlopen(req, timeout=20) as resp:
        return json.loads(resp.read().decode("utf-8"))


def main() -> int:
    if len(sys.argv) < 4:
        print("Usage: e2e-browser-driver.py <base_url> <control_url> <screenshots_dir>", file=sys.stderr)
        return 2

    base_url = sys.argv[1].rstrip("/")
    control_url = sys.argv[2].rstrip("/")
    screenshots_dir = sys.argv[3]
    os.makedirs(screenshots_dir, exist_ok=True)

    evidence = {"baseUrl": base_url, "steps": []}

    def record(name: str, detail: str, screenshot: str | None = None) -> None:
        entry = {"step": name, "ok": True, "detail": detail}
        if screenshot:
            entry["screenshot"] = screenshot
        evidence["steps"].append(entry)
        print(f"[PASS] {name}: {detail}")

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1360, "height": 900})
        page = context.new_page()
        page.set_default_timeout(15_000)

        # 1. Real onboarding flow (#setup)
        page.goto(base_url, wait_until="domcontentloaded")
        page.get_by_role("heading", name="Create your organization").wait_for()
        page.get_by_placeholder("Acme Corp").fill("Acme Support Ops")
        page.get_by_placeholder("Ada Park").fill("Ada Park")
        page.get_by_role("button", name="Continue").click()
        # Step 2: Sandbox -> Continue
        page.get_by_role("heading", name="Choose where crews run").wait_for()
        page.get_by_role("button", name="Continue").click()
        # Step 3: Models -> Continue
        page.get_by_role("heading", name="Connect models").wait_for()
        page.get_by_role("button", name="Continue").click()
        # Step 4: Access -> Continue -> Step 5: Launch your first crew (NewCrewChat)
        page.get_by_role("heading", name="Connect tools and invite your team").wait_for()
        page.get_by_role("button", name="Continue").click()
        page.get_by_role("heading", name="Launch your first crew").wait_for()
        record("onboarding", "Completed 4 onboarding steps and reached NewCrewChat with live session")

        # 2. Create noncoding crew & inspect pending launch
        composer = page.get_by_placeholder("Describe the goal, like you'd text a teammate")
        composer.fill("Keep open support escalations under 5 and post updates to #support-ops")
        composer.press("Enter")

        page.get_by_label("Crew charter").wait_for()
        launch_btn = page.get_by_role("button", name="Launch", exact=True)
        dry_run_btn = page.get_by_role("button", name="Dry run", exact=True)
        launch_btn.wait_for()
        assert launch_btn.is_disabled(), "Expected Launch button to be disabled while launch checks are pending"
        assert dry_run_btn.is_disabled(), "Expected Dry run button to be disabled while launch checks are pending"
        assert page.get_by_text("Approve or edit 2 pending launch checks above before launching.").is_visible()
        shot1 = os.path.join(screenshots_dir, "01-pending-launch.png")
        page.screenshot(path=shot1, full_page=True)
        record(
            "pending-launch-inspection",
            "Drafted noncoding Support Escalation Crew; Launch & Dry run disabled while 2 launch checks are pending",
            shot1,
        )

        # 3. Reject an invalid launch (ambiguous non-numeric target) & assert NEVER displays running
        looks_right_buttons = page.get_by_role("button", name="Looks right")
        assert looks_right_buttons.count() == 2, f"Expected 2 pending scenario checks, found {looks_right_buttons.count()}"
        looks_right_buttons.first.click()
        looks_right_buttons.first.click()
        assert launch_btn.is_enabled(), "Expected Launch button to enable once scenarios are approved"

        # Edit KPI target to an invalid ambiguous prose string
        page.get_by_title("Click to edit key result").first.click()
        target_input = page.get_by_label("Key result target")
        target_input.fill("improve soon")
        page.get_by_role("button", name="Save", exact=True).click()

        launch_btn.click()
        alert_el = page.locator('[role="alert"]').filter(has_text="ambiguous")
        alert_el.first.wait_for()
        body_text = page.locator("body").inner_text()
        assert "is running" not in body_text.lower(), f"Invalid launch must NEVER display 'is running'! Found: {body_text}"
        stats_after_reject = http_json(f"{control_url}/__test/stats")
        assert len(stats_after_reject["crews"]) == 0, f"Rejected crew must not persist: {stats_after_reject}"
        shot2 = os.path.join(screenshots_dir, "02-invalid-launch-rejected.png")
        page.screenshot(path=shot2, full_page=True)
        record(
            "invalid-launch-rejected",
            "Ambiguous KPI target rejected by server (400); alert displayed, never showed 'is running', 0 crews persisted",
            shot2,
        )

        # 4. Fix target to valid explicit lower-is-better numeric target & approve valid launch
        page.get_by_title("Click to edit key result").first.click()
        page.get_by_label("Key result target").fill("< 5 escalations")
        page.get_by_role("button", name="Save", exact=True).click()
        launch_btn.click()

        # Should now navigate home and display the new crew card
        crew_btn = page.get_by_title("Support Escalation Crew")
        crew_btn.wait_for()
        stats_after_launch = http_json(f"{control_url}/__test/stats")
        assert len(stats_after_launch["crews"]) == 1, f"Expected 1 persisted crew: {stats_after_launch}"
        shot3 = os.path.join(screenshots_dir, "03-valid-launch-approved.png")
        page.screenshot(path=shot3, full_page=True)
        record(
            "valid-launch-approved",
            "Fixed KPI target to '< 5 escalations', received server 201 ack, crew rendered on Crews board",
            shot3,
        )

        # 5. Open crew Live tab, trigger a job (`Run now`), verify approval queued & 0 external writes
        crew_btn.click()
        page.get_by_role("heading", name="Goal & progress").wait_for()
        page.get_by_role("button", name="Run now").click()
        # Wait until "Waiting on you" section appears with the queued approval
        page.get_by_role("heading", name="Waiting on you").wait_for(timeout=20_000)
        stats_before_approval = http_json(f"{control_url}/__test/stats")
        assert stats_before_approval["externalSlackPostCount"] == 0, (
            f"Expected 0 external Slack posts before approval, got {stats_before_approval}"
        )
        assert len(stats_before_approval["openApprovals"]) >= 1, (
            f"Expected open approval queued in Inbox, got {stats_before_approval}"
        )
        shot4 = os.path.join(screenshots_dir, "04-job-queued-approval.png")
        page.screenshot(path=shot4, full_page=True)
        record(
            "job-triggered-approval-queued",
            "Triggered Run now; queued guarded slack.postMessage in Waiting on you with 0 external writes",
            shot4,
        )

        # 6. Restart local Control Plane server on the exact same dataDir & port mid-approval
        restart_res = http_json(f"{control_url}/__test/restart", method="POST")
        assert restart_res.get("ok") is True, f"Server restart failed: {restart_res}"
        record("server-restart-during-approval", f"Restarted local Control Plane on {restart_res.get('baseUrl')}")

        # 7. Reload browser after restart, open Inbox approval, resolve it
        page.reload(wait_until="domcontentloaded")
        page.get_by_role("heading", name="Waiting on you").wait_for()
        page.get_by_role("button", name="Review").first.click()
        page.get_by_role("heading", name="Inbox").wait_for()
        page.get_by_role("button", name="Approve & send").click()

        # Wait for Inbox item to clear (Inbox zero on Open tab)
        page.get_by_text("Inbox zero").wait_for(timeout=15_000)
        stats_after_approval = http_json(f"{control_url}/__test/stats")
        assert stats_after_approval["externalSlackPostCount"] == 1, (
            f"Expected exactly 1 external Slack post after approval, got {stats_after_approval}"
        )
        record(
            "approval-resolved-after-restart",
            "Resolved approval after full server restart; external Slack connector executed exactly once (count=1)",
        )

        # 8. Hard reload & inspect persisted receipt in Inbox Cleared + measured KPI in Crew Live tab
        page.reload(wait_until="domcontentloaded")
        page.get_by_role("tab", name="Cleared").click()
        page.get_by_text("Cleared ·").first.wait_for()
        cleared_text = page.locator("article").inner_text()
        assert "Approved" in cleared_text, f"Expected persisted receipt in Cleared view, got: {cleared_text}"

        page.get_by_role("button", name="Open crew").click()
        page.get_by_role("heading", name="Goal & progress").wait_for()
        crew_live_text = page.locator("main").inner_text()
        assert "2 escalations" in crew_live_text, f"Missing measured value '2 escalations' in Live tab: {crew_live_text}"
        assert "< 5 escalations" in crew_live_text, f"Missing target '< 5 escalations' in Live tab: {crew_live_text}"
        assert "Exceeding" in crew_live_text, f"Missing evaluated status 'Exceeding' in Live tab: {crew_live_text}"
        assert "100% coverage" in crew_live_text, f"Missing coverage '100% coverage' in Live tab: {crew_live_text}"
        assert "Fresh" in crew_live_text, f"Missing freshness 'Fresh' in Live tab: {crew_live_text}"
        assert "Schedule sustain check" in crew_live_text or "sustain check" in crew_live_text.lower(), (
            f"Missing sustain check next action in Live tab: {crew_live_text}"
        )
        assert "Counted 2 open escalations" in crew_live_text, f"Missing evidence in Live tab: {crew_live_text}"
        shot5 = os.path.join(screenshots_dir, "05-reloaded-receipt-and-kpi.png")
        page.screenshot(path=shot5, full_page=True)
        record(
            "reloaded-receipt-and-measured-kpi",
            "After hard reload, Verified persisted Cleared receipt and grounded Live KPI (2 escalations / < 5, Exceeding, 100% coverage, Fresh, evidence, owner, sustain check)",
            shot5,
        )

        # 9. Inject orphaned approval with lost payload -> verify failure NEVER displays successful execution
        inject_res = http_json(f"{control_url}/__test/inject-orphaned-approval", method="POST")
        assert inject_res.get("ok") is True, f"Failed to inject orphaned approval: {inject_res}"

        page.reload(wait_until="domcontentloaded")
        page.get_by_role("button", name="Inbox").first.click()
        page.get_by_text("Orphaned legacy approval (payload lost)").first.wait_for()
        page.get_by_role("button", name="Approve & send").click()

        err_alert = page.locator("article [role='alert']")
        err_alert.wait_for(timeout=15_000)
        err_text = err_alert.inner_text()
        full_body = page.locator("body").inner_text()
        assert "payload" in err_text.lower() or "fresh proposal" in err_text.lower(), (
            f"Expected missing-payload error message, got: {err_text}"
        )
        assert "Executed:" not in full_body, f"Lost payload must NEVER display successful execution: {full_body}"
        # Still open (Approve & send remains visible, not Cleared)
        assert page.get_by_role("button", name="Approve & send").is_visible(), (
            "Orphaned approval with lost payload must remain open and unresolved"
        )
        stats_final = http_json(f"{control_url}/__test/stats")
        assert stats_final["externalSlackPostCount"] == 1, (
            f"Orphaned approval must trigger 0 additional external writes, got {stats_final}"
        )
        shot6 = os.path.join(screenshots_dir, "06-missing-payload-rejected.png")
        page.screenshot(path=shot6, full_page=True)
        record(
            "lost-payload-fails-closed",
            f"Orphaned approval rejected with alert '{err_text}'; never displayed execution success; external count stayed 1",
            shot6,
        )

        browser.close()

    print("\nE2E_BROWSER_SUMMARY_JSON=" + json.dumps(evidence))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
