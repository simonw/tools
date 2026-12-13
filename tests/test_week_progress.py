from datetime import datetime, timezone
from pathlib import Path

import pytest
from playwright.sync_api import Page, expect


@pytest.fixture
def week_url(unused_port_server):
    unused_port_server.start(Path(__file__).resolve().parents[1])
    return f"http://127.0.0.1:{unused_port_server.port}/week-progress.html"


def test_add_edit_and_remove_end_times(page: Page, week_url):
    page.goto(week_url)
    bars = page.get_by_role("progressbar")
    days = page.get_by_role("combobox")
    times = page.locator('input[type="time"]')
    titles = page.locator('input[type="text"]')
    title = "Research & planning #2 + review"
    expect(bars).to_have_count(1)

    page.get_by_role("button", name="Add end time").click()
    expect(bars).to_have_count(2)
    days.last.select_option("2")
    times.last.fill("18:45")
    times.last.blur()
    titles.last.fill(title)

    # Check the generated share link without relying on local storage.
    page.evaluate("localStorage.clear()")
    page.reload()
    expect(bars).to_have_count(2)
    expect(days.first).to_have_value("0")
    expect(times.first).to_have_value("00:00")
    expect(titles.first).to_have_value("")
    expect(days.last).to_have_value("2")
    expect(times.last).to_have_value("18:45")
    expect(titles.last).to_have_value(title)

    # A visit without any query parameters should remember both entries.
    page.goto(week_url)
    expect(bars).to_have_count(2)
    expect(titles.first).to_have_value("")
    expect(titles.last).to_have_value(title)
    page.get_by_role("button", name="Remove").first.click()
    expect(bars).to_have_count(1)
    page.goto(week_url)
    expect(days).to_have_value("2")
    expect(times).to_have_value("18:45")
    expect(titles).to_have_value(title)


@pytest.mark.browser_context_args(timezone_id="UTC")
def test_each_bar_rolls_over_independently(page: Page, week_url):
    # Wednesday noon is halfway through a week ending at midnight on Sunday.
    page.clock.install(time=datetime(2026, 1, 7, 11, tzinfo=timezone.utc))
    page.clock.pause_at(datetime(2026, 1, 7, 11, 59, tzinfo=timezone.utc))
    page.goto(week_url + "?day=3&time=12:00&day=0&time=00:00")
    bars = page.get_by_role("progressbar")
    expect(bars.first).to_have_attribute("aria-valuenow", "99.99")
    expect(bars.last).to_have_attribute("aria-valuenow", "49.99")
    expect(page.locator(".percent-remaining")).to_have_text(["0.01% remaining", "50.01% remaining"])
    page.clock.fast_forward(60_000)
    expect(bars.first).to_have_attribute("aria-valuenow", "0.00")
    expect(bars.last).to_have_attribute("aria-valuenow", "50.00")
    expect(page.locator(".percent-remaining")).to_have_text(["100.00% remaining", "50.00% remaining"])


def test_legacy_setting_and_single_week_link(page: Page, week_url):
    page.goto(week_url)
    page.evaluate(
        "localStorage.setItem('week-progress-settings', JSON.stringify({day: 5, time: '17:00'}))"
    )
    page.goto(week_url)
    expect(page.get_by_role("combobox")).to_have_value("5")
    expect(page.locator('input[type="time"]')).to_have_value("17:00")
    page.goto(week_url + "?day=1&time=09:30")
    expect(page.get_by_role("combobox")).to_have_value("1")
    expect(page.locator('input[type="time"]')).to_have_value("09:30")
