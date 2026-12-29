"""Annotate picks the form annotate.py picks: operand kind and width per position.

A tiny index replaces the fixture rows. Each mnemonic lists a wrong form
first and each form has its own latency, so the latency names the pick.
The byte-identity replies are stubbed: no wasm is necessary.
"""

from __future__ import annotations

import json

import pytest

pytest.importorskip("playwright.sync_api")

from conftest import FIXTURE_SITE_DATA, _free_port, _populate_site, _serve  # noqa: E402

# (architecture, form, latency)
FORMS = [
    ("x86", "ADD (R64, M64)", 7),
    ("x86", "ADD (M64, I32)", 9),
    ("x86", "ADD (R64, I32)", 1),
    ("x86", "ADD (R32, I8)", 5),
    ("x86", "ADD (R32, I32)", 2),
    ("x86", "ADD (R64, R64)", 3),
    ("x86", "JNE (Rel8)", 4),
    ("x86", "JNE (Rel32)", 6),
    ("arm", "FADD (<SD>, <SN>)", 8),
    ("arm", "FADD (<SD>, <SN>, <SM>)", 2),
]


@pytest.fixture(scope="module")
def forms_url(tmp_path_factory):
    out = tmp_path_factory.mktemp("web-forms")
    _populate_site(out)
    index = json.loads((FIXTURE_SITE_DATA / "search-index-instructions.json").read_text())
    archs = ["x86", "arm"]
    mnemonics = [form.split(" ")[0] for _, form, _ in FORMS]
    zero = [0] * len(FORMS)
    index.update(
        n=len(FORMS),
        arch=[[a, a] for a in archs],
        isa=[["BASE", "BASE", [], []]],
        perf=[["-", "-"]],
        summaries={},
        fields={},
        cols={
            "dkey": [form for _, form, _ in FORMS],
            "dmn": mnemonics,
            "sum": mnemonics,
            "arch": [archs.index(a) for a, _, _ in FORMS],
            **{name: zero for name in ("dform", "form", "mn", "key", "isa", "perf")},
        },
    )
    (out / "search-index-instructions.json").write_text(json.dumps(index))
    (out / "detail-chunks").mkdir(exist_ok=True)
    chunks: dict[str, dict] = {}
    for arch, form, lat in FORMS:
        row = {"uarch": "CORE", "latency": str(lat), "tpLoop": "1", "sourceKind": "measured"}
        chunks.setdefault(form.split(" ")[0][:3], {})[f"{arch}:{form.lower()}"] = {
            "measurements": [row]
        }
    for prefix, chunk in chunks.items():
        (out / "detail-chunks" / f"{prefix}.json").write_text(json.dumps(chunk))
    port = _free_port()
    with _serve(out, port):
        yield f"http://127.0.0.1:{port}/"


def _latencies(browser, url, text, isa="x86", identity=None):
    """The latency of each annotated line, None for a "# ??" line."""
    page = browser.new_page()
    try:
        page.goto(url)
        page.wait_for_function(
            "() => document.body.dataset.phase2 === 'done'", timeout=60_000, polling=100
        )
        lines = page.evaluate(
            """async ([text, isa, identity]) => {
                window.resolveIdentityKeys = async () => identity;
                document.querySelector('#ann-input').value = text;
                document.querySelector('#ann-isa').value = isa;
                await runAnnotate();
                return document.querySelector('#ann-output').textContent.split('\\n');
            }""",
            [text, isa, identity],
        )
    finally:
        page.close()
    return [int(float(t.split("lat=")[1].split("c ")[0])) if "lat=" in t else None for t in lines]


@pytest.mark.parametrize(
    "text,want",
    [
        ("add rax, 32\nadd rax, rbx\nadd rax, qword ptr [rbx]", [1, 3, 7]),
        ("addq $32, %rax\naddq %rbx, %rax\naddq (%rbx), %rax", [1, 3, 7]),
    ],
    ids=["intel", "att"],
)
def test_register_and_memory_forms(browser, forms_url, text, want):
    assert _latencies(browser, forms_url, text) == want


def test_immediate_width(browser, forms_url):
    assert _latencies(browser, forms_url, "add eax, 1000") == [2]


def test_a64_operand_count(browser, forms_url):
    assert _latencies(browser, forms_url, "fadd s0, s1, s2", isa="arm") == [2]


def test_an_immediate_is_not_a_comment(browser, forms_url):
    text = "fadd s0, #1, s2\nfadd s0, s1, #:lo12:x\nfadd s0, s1 // two operands"
    assert _latencies(browser, forms_url, text, isa="arm") == [2, 2, 8]


def test_a_commented_line_gets_one_row(browser, forms_url):
    text = "addq %rbx, %rax # 8-byte Spill\naddq %rbx, %rax\t#, tmp99\naddq $32, %rax #12.5"
    assert _latencies(browser, forms_url, text) == [3, 3, 1]
    done = "addq %rbx, %rax   # lat=9.0c cpi=1.0 [CORE, measured]\nfoo   # ??"
    assert _latencies(browser, forms_url, done) == [9, None]


def test_line_without_byte_identity_goes_to_the_matcher(browser, forms_url):
    """A branch target is a placeholder, so identity names no row."""
    reply = {"status": "no-row", "key": None}
    identity = [
        {**reply, "n": 1, "reason": "no catalog row (fixup placeholder covers an encoded field)"},
        {**reply, "n": 2, "reason": "no catalog row (iform ADD_GPRv_GPRv absent)"},
        {**reply, "n": 3, "reason": "no catalog row"},
    ]
    text = "jne .L3\nadd rax, rbx\nadd rax, 32"
    assert _latencies(browser, forms_url, text, identity=identity) == [6, None, None]


def test_a_width_in_the_summary_does_not_hide_it(browser, forms_url):
    """The operands of VPMADD52LUQ have 128 bits, the products 52."""
    page = browser.new_page()
    try:
        page.goto(forms_url)
        text = page.evaluate(
            """() => formatAnnotation(
                {summary: 'Adds 52-bit products.', display_key: 'VPMADD52LUQ (XMM, XMM, M128)'},
                [], {docs: true, perf: false})"""
        )
    finally:
        page.close()
    assert text == "Adds 52-bit products."
