"""Playwright tests for markdown-svg-renderer.html."""

import pathlib
import re
import struct
from urllib.parse import quote

import pytest
from playwright.sync_api import Page, expect


test_dir = pathlib.Path(__file__).parent.absolute()
root = test_dir.parent.absolute()


@pytest.mark.parametrize("width", [1280, 390])
@pytest.mark.parametrize("prefix", ["?url=", "#url="])
def test_url_starts_in_viewer_before_scripts_and_gist_load(
    page: Page, unused_port_server, width, prefix
):
    unused_port_server.start(root)
    page.set_viewport_size({"width": width, "height": 800})
    pending_scripts = []
    pending_gists = []
    script_pattern = "**/markdown-it@*/dist/markdown-it.min.js"
    page.route(script_pattern, lambda route: pending_scripts.append(route))
    page.route("https://gist.githubusercontent.com/**", lambda route: pending_gists.append(route))
    gist_url = "https://gist.github.com/simonw/abc123"
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
        + prefix + quote(gist_url, safe=""),
        wait_until="commit",
    )

    # The layout and loading message must work even while the first CDN script
    # is still pending, before the main application can run.
    expect(page.locator("#preview-status")).to_be_visible()
    expect(page.locator(".editor-pane")).to_be_hidden()
    expect(page.locator("#output")).to_be_empty()
    assert page.locator(".preview-pane").bounding_box()["width"] == width
    assert page.locator(".preview-pane").bounding_box()["height"] == 800

    # Let libraries load (including on the redirected legacy URL), but keep
    # the Gist response pending to verify the second loading phase too.
    page.unroute(script_pattern)
    for route in pending_scripts:
        route.continue_()
    expect(page.locator("#preview-status-message")).to_have_text("Loading Gist…")
    expect(page.locator(".editor-pane")).to_be_hidden()
    expect(page.locator("#output")).to_be_empty()
    assert len(pending_gists) == 1
    pending_gists[0].fulfill(body="# Loaded Gist", content_type="text/plain")

    expect(page.locator("#output h1")).to_contain_text("Loaded Gist")
    expect(page.locator("#preview-status")).to_be_hidden()
    expect(page.locator(".editor-pane")).to_be_hidden()
    assert page.locator(".preview-pane").bounding_box()["width"] == width
    page.get_by_role("button", name="Show source", exact=True).click()
    expect(page.locator(".editor-pane")).to_be_visible()
    expect(page.locator("#input")).to_have_value("# Loaded Gist")
    page.get_by_role("button", name="Hide source", exact=True).click()
    expect(page.locator(".editor-pane")).to_be_hidden()


@pytest.mark.parametrize("suffix", ["", "/deadbeef", "?x=1#file-example-md"])
def test_named_gist_avoids_rate_limited_api(page: Page, unused_port_server, suffix):
    unused_port_server.start(root)
    api_requests = []
    raw_requests = []

    def rate_limited(route):
        api_requests.append(route.request.url)
        route.fulfill(status=403, body="API rate limit exceeded")

    def raw_content(route):
        raw_requests.append(route.request.url)
        route.fulfill(body="# No API needed", content_type="text/plain")

    page.route("https://api.github.com/gists/*", rate_limited)
    page.route("https://gist.githubusercontent.com/**", raw_content)
    gist_url = "https://gist.github.com/simonw/abc123" + suffix
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html?url="
        + quote(gist_url, safe="")
    )
    expect(page.locator("#output h1")).to_contain_text("No API needed")
    revision = "deadbeef" if suffix == "/deadbeef" else ""
    assert raw_requests == [f"https://gist.githubusercontent.com/simonw/abc123/raw/{revision}"]
    assert api_requests == []


@pytest.mark.parametrize("kind", ["blob", "raw"])
def test_github_file_page_loads_from_raw_host(page: Page, unused_port_server, kind):
    unused_port_server.start(root)
    raw_requests = []

    def raw_content(route):
        raw_requests.append(route.request.url)
        route.fulfill(body="# From GitHub", content_type="text/plain")

    page.route("https://raw.githubusercontent.com/**", raw_content)
    page.route("https://github.com/**", lambda route: route.abort())
    github_url = (
        f"https://github.com/simonw/misc-datasette-notes/{kind}/main/"
        "many-to-many/m2m-code-review-guide.md"
    )
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html?url="
        + quote(github_url, safe="")
    )
    expect(page.locator("#output h1")).to_contain_text("From GitHub")
    assert raw_requests == [
        "https://raw.githubusercontent.com/simonw/misc-datasette-notes/main/"
        "many-to-many/m2m-code-review-guide.md"
    ]
    # The address bar and URL field keep the link the user supplied.
    assert quote(github_url, safe="") in page.url


def test_ownerless_gist_keeps_api_loading(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.route(
        "https://api.github.com/gists/abc123",
        lambda route: route.fulfill(
            json={"files": {"example.md": {"content": "# Ownerless Gist"}}}
        ),
    )
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html?url="
        + quote("https://gist.github.com/abc123", safe="")
    )
    expect(page.locator("#output h1")).to_contain_text("Ownerless Gist")


@pytest.mark.parametrize("action", ["Retry", "Edit URL"])
def test_gist_loading_error_recovery(page: Page, unused_port_server, action):
    unused_port_server.start(root)
    requests = []

    def gist_response(route):
        requests.append(route.request.url)
        if len(requests) == 1:
            route.fulfill(status=503, body="Unavailable")
        else:
            route.fulfill(body="# Recovered", content_type="text/plain")

    page.route("https://gist.githubusercontent.com/**", gist_response)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
        "?url=https%3A%2F%2Fgist.github.com%2Fsimonw%2Fabc123"
    )
    expect(page.locator("#preview-status-message")).to_have_text("Error: Raw gist fetch returned 503")
    expect(page.locator(".editor-pane")).to_be_hidden()
    expect(page.get_by_role("button", name="Retry", exact=True)).to_be_visible()
    page.get_by_role("button", name=action, exact=True).click()
    if action == "Edit URL":
        expect(page.locator(".editor-pane")).to_be_visible()
        expect(page.locator("#url-input")).to_be_focused()
        page.locator("#url-input").fill("https://gist.github.com/simonw/def456")
        page.get_by_role("button", name="Load", exact=True).click()

    expect(page.locator("#output h1")).to_contain_text("Recovered")
    expect(page.locator("#preview-status")).to_be_hidden()
    expect(page.locator(".editor-pane")).to_be_hidden()
    assert requests[-1].endswith("abc123/raw/" if action == "Retry" else "def456/raw/")


def test_svg_is_rendered_raw_in_a_network_isolated_iframe(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    leaked_urls = []

    def record_leak(route):
        leaked_urls.append(route.request.url)
        route.abort()

    page.route("**/svg-leak-probe-*", record_leak)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )

    svg = """<svg viewBox="0 0 120 80" xmlns="http://www.w3.org/2000/svg">
  <style>.wheel { fill: #22c55e; }</style>
  <defs><circle id="wheel" class="wheel" r="20"/></defs>
  <use href="#wheel" x="30" y="40"/>
  <use href="#wheel" x="90" y="40"/>
  <script>
    document.documentElement.setAttribute("data-script-ran", "yes");
    fetch("http://127.0.0.1:%s/svg-leak-probe-script");
  </script>
  <image href="http://127.0.0.1:%s/svg-leak-probe-image"/>
  <foreignObject width="10" height="10">
    <iframe xmlns="http://www.w3.org/1999/xhtml"
      src="http://127.0.0.1:%s/svg-leak-probe-frame"></iframe>
  </foreignObject>
</svg>""" % ((unused_port_server.port,) * 3)

    page.locator("#input").fill(f"```svg\n{svg}\n```")
    block = page.locator("svg-block")
    expect(block).to_be_visible()

    # The SVG is not passed through an allowlist, so valid SVG features such
    # as style and use survive intact.
    assert block.get_attribute("data-svg") == svg + "\n"

    iframe_locator = page.locator("svg-block iframe")
    assert iframe_locator.get_attribute("sandbox") == ""
    csp = iframe_locator.get_attribute("csp")
    assert csp is not None
    assert "default-src 'none'" in csp
    assert "script-src 'none'" in csp
    assert "style-src 'unsafe-inline'" in csp
    assert "img-src data: blob:" in csp

    srcdoc = iframe_locator.get_attribute("srcdoc")
    assert srcdoc is not None
    assert srcdoc.startswith(
        '<!doctype html>\n<meta http-equiv="Content-Security-Policy"'
    )

    iframe_element = iframe_locator.element_handle()
    assert iframe_element is not None
    iframe = iframe_element.content_frame()
    assert iframe is not None
    expect(iframe.locator("use")).to_have_count(2)
    expect(iframe.locator("circle")).to_have_css("fill", "rgb(34, 197, 94)")

    page.wait_for_timeout(500)
    assert iframe.locator("svg").get_attribute("data-script-ran") is None
    assert leaked_urls == []


ANIMATED_SMIL_SVG = """<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
  <rect x="0" y="0" width="50" height="100" fill="#dc2626">
    <animate attributeName="x" from="0" to="150" dur="2s" repeatCount="indefinite"/>
  </rect>
</svg>"""

ANIMATED_CSS_SVG = """<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
  <style>
    rect { animation: slide 3s linear infinite; }
    @keyframes slide {
      from { transform: translateX(0); }
      to { transform: translateX(150px); }
    }
  </style>
  <rect x="0" y="0" width="50" height="100" fill="#2563eb"/>
</svg>"""

STATIC_SVG = """<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
  <circle cx="50" cy="50" r="40" fill="#22c55e"/>
</svg>"""


def fill_svg_block(page, svg):
    page.locator("#input").fill(f"```svg\n{svg}\n```")
    expect(page.locator("svg-block")).to_be_visible()
    return page.locator("svg-block")


def test_details_toggle_with_markdown_and_svg(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    page.locator("#input").fill(f"""## Reasoning

<details><summary>Reasoning</summary>

Some **formatted** text.

1. First step
2. Second step

```svg
{STATIC_SVG}
```

</details>

## Response

Outside the disclosure.
""")
    details = page.locator("#output details")
    expect(details).to_have_count(1)
    expect(details.locator("summary")).to_have_text("Reasoning")
    expect(details.locator("strong")).to_be_hidden()
    expect(page.get_by_text("Outside the disclosure.", exact=True)).to_be_visible()

    details.locator("summary").click()
    expect(details).to_have_attribute("open", "")
    expect(details.locator("strong")).to_be_visible()
    expect(details.locator("li")).to_have_text(["First step", "Second step"])
    expect(details.locator("svg-block iframe")).to_be_visible()
    assert details.locator("svg-block").get_attribute("data-svg") == STATIC_SVG + "\n"

    details.locator("summary").press("Enter")
    expect(details.locator("strong")).to_be_hidden()
    expect(details.locator("svg-block iframe")).to_be_hidden()


def test_details_open_nested_and_literal_code(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    literal = "<details><summary>Example</summary></details>"
    page.locator("#input").fill(f"""<details open><summary>Outer</summary>

Outer content.

<details><summary>Inner</summary>

Inner content.

</details>

</details>

`{literal}`

```text
{literal}
```
""")
    outer = page.locator("#output > details")
    inner = outer.locator("details")
    expect(page.locator("#output details")).to_have_count(2)
    expect(outer).to_have_attribute("open", "")
    expect(outer.locator("p").first).to_be_visible()
    expect(inner.locator("p")).to_be_hidden()
    inner.locator("summary").click()
    expect(inner.locator("p")).to_be_visible()
    expect(page.locator("#output > p > code")).to_have_text(literal)
    expect(page.locator("#output pre code")).to_have_text(literal + "\n")


def test_heading_link_opens_details_in_its_section(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.route(
        "https://gist.githubusercontent.com/**",
        lambda route: route.fulfill(
            body="""## Reasoning

Intro paragraph.

<details><summary>First trace</summary>

First reasoning.

</details>

<details><summary>Extra trace</summary>

Extra reasoning.

</details>

### Notes

<details><summary>Notes trace</summary>

Notes content.

</details>

## Response

First response.

## Reasoning

<details><summary>Second trace</summary>

Second reasoning.

</details>
""",
            content_type="text/plain",
        ),
    )
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html?url="
        + quote("https://gist.github.com/simonw/abc123", safe="")
        + "#reasoning-1"
    )
    details = page.locator("#output details")
    first, extra, notes, second = (details.nth(i) for i in range(4))
    expect(second).to_have_attribute("open", "")
    expect(page.get_by_text("Second reasoning.")).to_be_in_viewport()
    for closed in (first, extra, notes):
        expect(closed).not_to_have_attribute("open", "")

    # Following a heading's anchor link within the page opens every details
    # element up to the next heading, but none beyond it.
    page.locator("#reasoning .header-anchor").click()
    expect(first).to_have_attribute("open", "")
    expect(extra).to_have_attribute("open", "")
    expect(page.get_by_text("First reasoning.")).to_be_visible()
    expect(page.get_by_text("Extra reasoning.")).to_be_visible()
    expect(notes).not_to_have_attribute("open", "")

    page.locator("#notes .header-anchor").click()
    expect(notes).to_have_attribute("open", "")

    # A section with no details elements leaves the following section alone.
    second.evaluate("details => details.open = false")
    page.locator("#response .header-anchor").click()
    expect(page).to_have_url(re.compile("#response$"))
    expect(second).not_to_have_attribute("open", "")


def test_static_svg_has_no_mp4_tab(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    expect(block.locator('button[data-tab="png"]')).to_be_visible()
    assert block.locator('button[data-tab="mp4"]').count() == 0


def test_smil_animation_gets_mp4_tab_with_detected_duration(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    ffmpeg_requests = []
    page.on(
        "request",
        lambda request: "/@ffmpeg/" in request.url
        and ffmpeg_requests.append(request.url),
    )
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, ANIMATED_SMIL_SVG)

    # ffmpeg.wasm is heavy (~31 MB) so it must not load until the MP4 tab is
    # first selected.
    page.wait_for_timeout(200)
    assert ffmpeg_requests == []

    with page.expect_request("**/@ffmpeg/core**"):
        block.locator('button[data-tab="mp4"]').click()
    panel = block.locator('.panel[data-panel="mp4"]')
    expect(panel.locator("input")).to_have_value("2")
    expect(panel.locator(".mp4-generate")).to_be_visible()


def test_css_animation_gets_mp4_tab_with_detected_duration(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, ANIMATED_CSS_SVG)
    block.locator('button[data-tab="mp4"]').click()
    expect(block.locator('.panel[data-panel="mp4"] input')).to_have_value("3")


def test_generate_mp4(page: Page, unused_port_server):
    """Full pipeline: captures frames, loads ffmpeg.wasm from jsdelivr
    (~31 MB, so this test needs network access) and encodes an H.264 MP4."""
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, ANIMATED_SMIL_SVG)
    block.locator('button[data-tab="mp4"]').click()
    panel = block.locator('.panel[data-panel="mp4"]')
    panel.locator("input").fill("0.3")
    panel.locator(".mp4-generate").click()

    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible(timeout=180_000)
    assert "Download MP4 (" in download_button.text_content()

    # Fetch the generated bytes from the video blob URL and sanity-check the
    # MP4 container: ftyp header, and faststart (moov before mdat).
    head = page.evaluate(
        """() => {
      const video = document.querySelector("svg-block").shadowRoot
        .querySelector("video");
      return fetch(video.src)
        .then((r) => r.arrayBuffer())
        .then((buf) => Array.from(new Uint8Array(buf.slice(0, 4096))));
    }"""
    )
    data = bytes(head)
    assert data[4:8] == b"ftyp"
    assert b"moov" in data
    assert b"avc1" in data


def test_html_block_rendered_in_sandboxed_iframe_with_csp(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    leaked_urls = []

    def record_leak(route):
        leaked_urls.append(route.request.url)
        route.abort()

    page.route("**/html-leak-probe-*", record_leak)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )

    html = """<div id="greeting">Hello HTML</div>
<script>
  document.getElementById("greeting").setAttribute("data-script-ran", "yes");
  fetch("http://127.0.0.1:%s/html-leak-probe-script");
</script>
<img src="http://127.0.0.1:%s/html-leak-probe-image"/>
<iframe src="http://127.0.0.1:%s/html-leak-probe-frame"></iframe>""" % ((unused_port_server.port,) * 3)

    page.locator("#input").fill(f"```html\n{html}\n```")
    block = page.locator("html-block")
    expect(block).to_be_visible()

    assert block.get_attribute("data-html") == html + "\n"

    iframe_locator = page.locator("html-block iframe")
    assert iframe_locator.get_attribute("sandbox") == "allow-scripts"

    csp = iframe_locator.get_attribute("csp")
    assert csp is not None
    assert "default-src 'none'" in csp
    assert "cdnjs.cloudflare.com" in csp
    assert "cdn.jsdelivr.net" in csp
    assert "unpkg.com" in csp
    assert "esm.sh" in csp

    srcdoc = iframe_locator.get_attribute("srcdoc")
    assert srcdoc is not None
    assert srcdoc.startswith(
        '<!doctype html>\n<meta http-equiv="Content-Security-Policy"'
    )
    assert "cdnjs.cloudflare.com" in srcdoc
    assert "cdn.jsdelivr.net" in srcdoc
    assert "unpkg.com" in srcdoc
    assert "esm.sh" in srcdoc

    iframe_element = iframe_locator.element_handle()
    assert iframe_element is not None
    iframe = iframe_element.content_frame()
    assert iframe is not None

    expect(iframe.locator("#greeting")).to_have_text("Hello HTML")
    expect(iframe.locator("#greeting")).to_have_attribute("data-script-ran", "yes")

    page.wait_for_timeout(500)
    assert leaked_urls == []

    # Verify tabs
    code_button = block.locator('button[data-tab="code"]')
    expect(code_button).to_be_visible()
    code_button.click()
    expect(block.locator('.panel[data-panel="code"] pre')).to_have_text(html + "\n")

    # Verify copy button in code tab
    copy_button = block.locator('.panel[data-panel="code"] .copy-btn')
    expect(copy_button).to_be_visible()
    expect(copy_button.locator('svg.copy-icon')).to_be_visible()
    copy_button.click()
    expect(copy_button).to_have_text("Copied!")
    expect(copy_button.locator('svg.check-icon')).to_be_visible()


def test_svg_code_tab_has_copy_button(page: Page, unused_port_server):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    code_button = block.locator('button[data-tab="code"]')
    code_button.click()
    expect(block.locator('.panel[data-panel="code"] pre')).to_have_text(STATIC_SVG + "\n")

    copy_button = block.locator('.panel[data-panel="code"] .copy-btn')
    expect(copy_button).to_be_visible()
    expect(copy_button.locator('svg.copy-icon')).to_be_visible()
    copy_button.click()
    expect(copy_button).to_have_text("Copied!")
    expect(copy_button.locator('svg.check-icon')).to_be_visible()




# Safari (desktop and iOS) cannot encode WebP from a canvas: toBlob silently
# hands back a PNG instead. Emulate that so the @jsquash/webp fallback path
# runs in Chromium.
SAFARI_NO_WEBP_INIT_SCRIPT = """
(() => {
  const original = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    if (type === "image/webp") type = "image/png";
    return original.call(this, callback, type, quality);
  };
})();
"""


def read_rendered_image_bytes(page, panel):
    """Fetch the rendered <img> blob from the given tab panel."""
    return bytes(
        page.evaluate(
            """(panel) => {
      const img = document.querySelector("svg-block").shadowRoot
        .querySelector(`.panel[data-panel="${panel}"] img`);
      return fetch(img.src)
        .then((r) => r.arrayBuffer())
        .then((buf) => Array.from(new Uint8Array(buf)));
    }""",
            panel,
        )
    )


@pytest.mark.parametrize("pixel_ratio", [1, 1.5, 2])
def test_png_export_uses_device_pixels(browser, unused_port_server, pixel_ratio):
    unused_port_server.start(root)
    with browser.new_context(
        viewport={"width": 1280, "height": 800}, device_scale_factor=pixel_ratio
    ) as context:
        page = context.new_page()
        page.goto(
            f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
        )
        svg = """<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">
  <circle cx="100" cy="50" r="40" fill="#22c55e"/>
</svg>"""
        block = fill_svg_block(page, svg)
        css_width = block.evaluate("block => block.clientWidth")
        block.locator('button[data-tab="png"]').click()
        panel = block.locator('.panel[data-panel="png"]')
        expect(panel.locator(".image-actions button")).to_be_visible()

        # Check the encoded file, not just the image's layout dimensions.
        data = read_rendered_image_bytes(page, "png")
        assert data[:8] == b"\x89PNG\r\n\x1a\n"
        width, height = struct.unpack(">II", data[16:24])
        assert abs(width - css_width * pixel_ratio) <= 0.5
        assert abs(height - width / 2) <= 0.5
        assert abs(panel.locator("img").bounding_box()["width"] - css_width) <= 0.5


def test_png_export_refreshes_after_window_and_layout_resizes(page, unused_port_server):
    unused_port_server.start(root)
    page.set_viewport_size({"width": 800, "height": 800})
    page.route(
        "https://gist.githubusercontent.com/**",
        lambda route: route.fulfill(
            body=f"```svg\n{STATIC_SVG}\n```", content_type="text/plain"
        ),
    )
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html?url="
        + quote("https://gist.github.com/simonw/abc123", safe="")
    )
    block = page.locator("svg-block")
    expect(block).to_be_visible()
    png_tab = block.locator('button[data-tab="png"]')
    png_tab.click()
    panel = block.locator('.panel[data-panel="png"]')
    image = panel.locator("img")
    expect(panel.locator(".image-actions button")).to_be_visible()
    original_src = image.get_attribute("src")
    original_width, _ = struct.unpack(">II", read_rendered_image_bytes(page, "png")[16:24])

    # Reopening an unchanged export should reuse its blob.
    block.locator('button[data-tab="render"]').click()
    png_tab.click()
    expect(image).to_have_attribute("src", original_src)

    page.set_viewport_size({"width": 1280, "height": 800})
    expect(image).not_to_have_attribute("src", original_src)
    resized_src = image.get_attribute("src")
    resized_width, _ = struct.unpack(">II", read_rendered_image_bytes(page, "png")[16:24])
    assert resized_width > original_width

    # Toggling the editor changes the preview width without a window resize.
    page.get_by_role("button", name="Show source", exact=True).click()
    expect(image).not_to_have_attribute("src", resized_src)
    split_src = image.get_attribute("src")
    split_width, _ = struct.unpack(">II", read_rendered_image_bytes(page, "png")[16:24])
    assert split_width < resized_width

    # An inactive format is refreshed lazily when reopened at its new size.
    block.locator('button[data-tab="render"]').click()
    page.get_by_role("button", name="Hide source", exact=True).click()
    png_tab.click()
    expect(image).not_to_have_attribute("src", split_src)
    final_width, _ = struct.unpack(">II", read_rendered_image_bytes(page, "png")[16:24])
    assert final_width == resized_width


@pytest.mark.parametrize("old_encode_succeeds", [True, False])
def test_resized_png_ignores_a_stale_encode(page, unused_port_server, old_encode_succeeds):
    unused_port_server.start(root)
    page.add_init_script("""(() => {
      window.pendingPngEncodes = [];
      const original = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function(callback, type, quality) {
        if (type !== "image/png") return original.call(this, callback, type, quality);
        original.call(this, blob => {
          pendingPngEncodes.push((succeeds = true) => callback(succeeds ? blob : null));
        }, type, quality);
      };
    })();""")
    page.set_viewport_size({"width": 800, "height": 800})
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    block.locator('button[data-tab="png"]').click()
    page.wait_for_function("pendingPngEncodes.length === 1")

    page.set_viewport_size({"width": 1280, "height": 800})
    page.wait_for_function("pendingPngEncodes.length === 2")
    page.evaluate("pendingPngEncodes[1]()")
    panel = block.locator('.panel[data-panel="png"]')
    expect(panel.locator(".image-actions button")).to_be_visible()
    latest_src = panel.locator("img").get_attribute("src")
    latest_data = read_rendered_image_bytes(page, "png")

    # Deliver the older completion after the resized image is already shown.
    page.evaluate("succeeds => pendingPngEncodes[0](succeeds)", old_encode_succeeds)
    expect(panel.locator("img")).to_have_attribute("src", latest_src)
    expect(panel.locator(".image-status")).to_be_hidden()
    assert read_rendered_image_bytes(page, "png") == latest_data


# Most browsers cannot encode AVIF from a canvas either. Force that, so the
# @jsquash/avif fallback runs even if Chromium gains a native encoder.
NO_NATIVE_AVIF_INIT_SCRIPT = """
(() => {
  const original = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    if (type === "image/avif") type = "image/png";
    return original.call(this, callback, type, quality);
  };
})();
"""

# Emulate a browser that can encode AVIF natively by relabelling the JPEG
# Chromium produces at the requested quality, to check the wasm encoder is
# then never fetched.
NATIVE_AVIF_INIT_SCRIPT = """
(() => {
  const original = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    if (type !== "image/avif") return original.call(this, callback, type, quality);
    return original.call(
      this,
      (blob) => callback(blob && new Blob([blob], { type: "image/avif" })),
      "image/jpeg",
      quality
    );
  };
})();
"""

# Mobile Safari encodes AVIF natively but ignores the quality argument.
# Emulate that by relabelling a PNG: every quality level is the same size.
NATIVE_AVIF_IGNORING_QUALITY_INIT_SCRIPT = """
(() => {
  const original = HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
    if (type !== "image/avif") return original.call(this, callback, type, quality);
    return original.call(
      this,
      (blob) => callback(blob && new Blob([blob], { type: "image/avif" })),
      "image/png"
    );
  };
})();
"""


def track_jsquash_requests(page, codec="webp"):
    requests = []
    page.on(
        "request",
        lambda request: f"/@jsquash/{codec}" in request.url
        and requests.append(request.url),
    )
    return requests


@pytest.mark.parametrize(
    "format, force_wasm", [("png", False), ("jpeg", False), ("webp", False), ("webp", True)]
)
def test_raster_export_ignores_invalid_xml_comments_and_preserves_cdata(
    page: Page, unused_port_server, format, force_wasm
):
    unused_port_server.start(root)
    if force_wasm:
        page.add_init_script(SAFARI_NO_WEBP_INIT_SCRIPT)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    # HTML previews accept these comments, but SVG image decoding uses XML,
    # where both repeated hyphens and a final hyphen are invalid. The literal
    # comment in CDATA is CSS selector content and must remain unchanged.
    svg = """<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
  <!-- -------- SECTION -------- -->
  <!-- trailing--->
  <style><![CDATA[
    rect[data-label="<!-- keep -->"] { fill: #22c55e; }
  ]]></style>
  <rect data-label="&lt;!-- keep --&gt;" width="100" height="100" fill="red"/>
</svg>"""
    block = fill_svg_block(page, svg)
    block.locator(f'button[data-tab="{format}"]').click()
    panel = block.locator(f'.panel[data-panel="{format}"]')
    expect(panel.locator(".image-actions button")).to_be_visible(timeout=60_000)
    data = read_rendered_image_bytes(page, format)
    if format == "png":
        assert data[:8] == b"\x89PNG\r\n\x1a\n"
    elif format == "jpeg":
        assert data[:3] == b"\xff\xd8\xff"
    else:
        assert data[:4] == b"RIFF"
        assert data[8:12] == b"WEBP"

    pixel = panel.locator("img").evaluate("""async (img) => {
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, 1, 1);
      return Array.from(ctx.getImageData(0, 0, 1, 1).data);
    }""")
    assert all(abs(actual - expected) <= 5 for actual, expected in zip(pixel, [34, 197, 94, 255]))

    # Cleaning the exported copy must not change the user's original code.
    assert block.get_attribute("data-svg") == svg + "\n"
    block.locator('button[data-tab="code"]').click()
    expect(block.locator('.panel[data-panel="code"] pre')).to_have_text(svg + "\n")


def test_animation_detection_and_snapshot_ignore_invalid_xml_comments(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    svg = ANIMATED_SMIL_SVG.replace(
        "<rect", "<!-- -------- SECTION -------- --><!-- trailing--->\n<rect"
    )
    block = fill_svg_block(page, svg)
    expect(block.locator('button[data-tab="mp4"]')).to_be_visible()
    # Without a successful XML parse, detection finds the animation tag but
    # cannot read its duration.
    assert block.evaluate("block => block._animation.duration") == 2
    result = block.evaluate("""async (block) => {
      const bytes = await block.snapshotFrame(0, 200, 100);
      const bitmap = await createImageBitmap(new Blob([bytes], {type: "image/png"}));
      const canvas = document.createElement("canvas");
      canvas.width = 200;
      canvas.height = 100;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      return {
        header: Array.from(bytes.slice(0, 8)),
        pixel: Array.from(ctx.getImageData(25, 50, 1, 1).data)
      };
    }""")
    assert bytes(result["header"]) == b"\x89PNG\r\n\x1a\n"
    assert result["pixel"] == [220, 38, 38, 255]


def test_webp_tab_uses_native_encoder_when_available(page: Page, unused_port_server):
    unused_port_server.start(root)
    jsquash_requests = track_jsquash_requests(page)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    block.locator('button[data-tab="webp"]').click()

    panel = block.locator('.panel[data-panel="webp"]')
    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible()
    assert "Download WEBP (" in download_button.text_content()

    data = read_rendered_image_bytes(page, "webp")
    assert data[:4] == b"RIFF"
    assert data[8:12] == b"WEBP"

    # Chromium encodes WebP natively so the wasm encoder must not be fetched.
    page.wait_for_timeout(200)
    assert jsquash_requests == []


def test_webp_tab_falls_back_to_jsquash_without_native_support(
    page: Page, unused_port_server
):
    """Loads @jsquash/webp from jsdelivr, so this test needs network access."""
    unused_port_server.start(root)
    jsquash_requests = track_jsquash_requests(page)
    page.add_init_script(SAFARI_NO_WEBP_INIT_SCRIPT)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)

    # PNG rendering must not trigger the encoder download.
    block.locator('button[data-tab="png"]').click()
    expect(
        block.locator('.panel[data-panel="png"] .image-actions button')
    ).to_be_visible()
    assert jsquash_requests == []

    with page.expect_request("**/@jsquash/webp@*/encode.js/+esm"):
        block.locator('button[data-tab="webp"]').click()

    panel = block.locator('.panel[data-panel="webp"]')
    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible(timeout=60_000)
    assert "Download WEBP (" in download_button.text_content()

    data = read_rendered_image_bytes(page, "webp")
    assert data[:4] == b"RIFF"
    assert data[8:12] == b"WEBP"


def test_avif_tab_skips_jsquash_when_browser_encodes_avif(
    page: Page, unused_port_server
):
    unused_port_server.start(root)
    jsquash_requests = track_jsquash_requests(page, "avif")
    page.add_init_script(NATIVE_AVIF_INIT_SCRIPT)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    block.locator('button[data-tab="avif"]').click()

    panel = block.locator('.panel[data-panel="avif"]')
    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible()
    assert "Download AVIF (" in download_button.text_content()

    page.wait_for_timeout(200)
    assert jsquash_requests == []


def test_avif_tab_falls_back_to_jsquash_without_native_support(
    page: Page, unused_port_server
):
    """Loads @jsquash/avif from jsdelivr, so this test needs network access."""
    unused_port_server.start(root)
    jsquash_requests = track_jsquash_requests(page, "avif")
    page.add_init_script(NO_NATIVE_AVIF_INIT_SCRIPT)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)

    # Other formats must not trigger the encoder download.
    block.locator('button[data-tab="webp"]').click()
    expect(
        block.locator('.panel[data-panel="webp"] .image-actions button')
    ).to_be_visible()
    assert jsquash_requests == []

    with page.expect_request("**/@jsquash/avif@*/encode.js/+esm"):
        block.locator('button[data-tab="avif"]').click()

    panel = block.locator('.panel[data-panel="avif"]')
    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible(timeout=60_000)
    assert "Download AVIF (" in download_button.text_content()

    data = read_rendered_image_bytes(page, "avif")
    assert data[4:8] == b"ftyp"
    assert data[8:12] == b"avif"


def test_avif_encoder_download_can_be_retried_after_a_failure(
    page: Page, unused_port_server
):
    """Loads @jsquash/avif from jsdelivr, so this test needs network access."""
    unused_port_server.start(root)
    page.add_init_script(NO_NATIVE_AVIF_INIT_SCRIPT)
    attempts = []

    def fail_first_attempt(route):
        attempts.append(route.request.url)
        if len(attempts) == 1:
            route.abort()
        else:
            route.fallback()

    page.route("**/@jsquash/avif@*/encode.js/+esm", fail_first_attempt)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)
    panel = block.locator('.panel[data-panel="avif"]')

    block.locator('button[data-tab="avif"]').click()
    expect(panel.locator(".image-status")).to_contain_text("Could not render AVIF")

    block.locator('button[data-tab="png"]').click()
    block.locator('button[data-tab="avif"]').click()
    download_button = panel.locator(".image-actions button")
    expect(download_button).to_be_visible(timeout=60_000)
    assert len(attempts) == 2
    data = read_rendered_image_bytes(page, "avif")
    assert data[8:12] == b"avif"


def test_avif_tab_falls_back_to_jsquash_when_native_encoder_ignores_quality(
    page: Page, unused_port_server
):
    """Loads @jsquash/avif from jsdelivr, so this test needs network access."""
    unused_port_server.start(root)
    page.add_init_script(NATIVE_AVIF_IGNORING_QUALITY_INIT_SCRIPT)
    page.goto(
        f"http://127.0.0.1:{unused_port_server.port}/markdown-svg-renderer.html"
    )
    block = fill_svg_block(page, STATIC_SVG)

    with page.expect_request("**/@jsquash/avif@*/encode.js/+esm"):
        block.locator('button[data-tab="avif"]').click()

    download_button = block.locator('.panel[data-panel="avif"] .image-actions button')
    expect(download_button).to_be_visible(timeout=60_000)
    data = read_rendered_image_bytes(page, "avif")
    assert data[4:8] == b"ftyp"
    assert data[8:12] == b"avif"
