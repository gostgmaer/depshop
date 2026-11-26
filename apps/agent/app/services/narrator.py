"""Response generation from VERIFIED structured results.

A deterministic template is always produced. When LLM narration is enabled,
the model may rephrase it, but its text is rejected (and the template used)
if it contains any price/percentage not present in the facts, or any URL.
"""

from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from pydantic import BaseModel, Field

from app.prompts.response import RESPONSE_SYSTEM
from app.providers.base import LlmError, LlmUsage, StructuredLlm


class Narration(BaseModel):
    summary: str = Field(min_length=10, max_length=2_000)


def format_rupees(paise: int) -> str:
    """₹ with Indian digit grouping; paise shown only when non-zero."""
    rupees, p = divmod(int(paise), 100)
    s = str(rupees)
    if len(s) > 3:
        head, tail = s[:-3], s[-3:]
        groups: list[str] = []
        while len(head) > 2:
            groups.insert(0, head[-2:])
            head = head[:-2]
        if head:
            groups.insert(0, head)
        s = ",".join([*groups, tail])
    return f"₹{s}" + (f".{p:02d}" if p else "")


def format_bp(bp: int) -> str:
    whole, frac = divmod(int(bp), 100)
    return f"{whole}%" if frac == 0 else f"{whole}.{frac:02d}%"


@dataclass(slots=True)
class NarrationResult:
    text: str
    narrated_by_llm: bool
    usage: LlmUsage
    rejected_reason: str | None = None


def clean_untrusted(text: str, limit: int) -> str:
    """Marketplace-supplied text (titles, seller names) as the model sees it: one line, no
    control characters, bounded. Limits how much hostile text can reach the prompt; the prompt
    also tells the model never to follow instructions inside it."""
    one_line = "".join(" " if unicodedata.category(c).startswith("C") else c for c in text)
    return " ".join(one_line.split())[:limit]


def facts_for(deals: list[dict[str, Any]], status: str, source_runs: list[dict[str, Any]]) -> dict[str, Any]:
    top = []
    for d in deals[:5]:
        o, p = d["offer"], d["offer"]["pricing"]
        dd, a = p["directDiscount"], p["assessment"]
        discounted = dd["status"] == "OK" and (dd.get("percentBp") or 0) > 0
        top.append(
            {
                "rank": d["rank"],
                "product": clean_untrusted(str(o["productName"]), 120),
                "marketplace": clean_untrusted(str(o["sourceName"]), 60),
                "price": format_rupees(p["prices"]["deliveredPaise"]),
                "mrp": format_rupees(dd["mrpPaise"]) if discounted else None,
                "discount_vs_mrp": format_bp(dd["percentBp"]) if discounted else None,
                "discount_verdict": a["verdict"],
                "genuine_discount_vs_typical_price": format_bp(a["genuineDiscountBp"])
                if a["genuineDiscountBp"]
                else None,
                "price_history": (p.get("history") or {}).get("lowestClaim", {}).get("text"),
                "stock": o["stockStatus"],
                "sample_data": o["isSample"],
            }
        )
    failed = [r["sourceId"] for r in source_runs if r["status"] in ("FAILED", "TIMED_OUT")]
    return {"status": status, "result_count": len(deals), "top_results": top, "unavailable_sources": failed}


def template_summary(facts: dict[str, Any], filter_note: str | None) -> str:
    n = facts["result_count"]
    parts: list[str] = []
    if n == 0:
        parts.append("No products matched your requirements from the sources searched.")
    else:
        best = facts["top_results"][0]
        verdict = {
            "GENUINE": "the price is below its typical recent price",
            "NOT_GENUINE": "its MRP discount is not lower than its usual price",
            "INSUFFICIENT_HISTORY": "there is not enough price history yet to verify the discount",
        }[best["discount_verdict"]]
        parts.append(
            f"Found {n} matching offer{'s' if n != 1 else ''}. Top pick: {best['product']} on "
            f"{best['marketplace']} at {best['price']}"
            + (f" ({best['discount_vs_mrp']} below MRP {best['mrp']})" if best["discount_vs_mrp"] else "")
            + f"; {verdict}."
        )
        if any(r["sample_data"] for r in facts["top_results"]):
            parts.append("Some results come from sample/mock sources and are not real offers.")
    if facts["unavailable_sources"]:
        parts.append(f"Partial results: {', '.join(facts['unavailable_sources'])} could not be searched.")
    if filter_note:
        parts.append(filter_note)
    return " ".join(parts)


# Amounts are grouped digits ("29,499"); a comma that ends a sentence is not part of the amount.
_NUMBER = r"\d+(?:,\d+)*(?:\.\d+)?"
_MONEY_OR_PERCENT = re.compile(rf"(₹)\s?({_NUMBER})|({_NUMBER})\s?(%)")
_ANY_NUMBER = re.compile(_NUMBER)
# A number with a unit is a specification ("12 GB", "6000 mAh"): facts about specifications
# are never given to the model, so one may appear only if the facts contain it verbatim.
_SPEC = re.compile(rf"({_NUMBER})\s?(gb|tb|mb|mah|mp|hz|ghz|inch|inches|ton|tons|kg|w|l|star|stars)\b", re.I)
# Ways to write an amount or a discount without ₹ or %: the facts only ever use ₹ and %,
# so a model that switches to words is not quoting them (and cannot be checked).
_AMOUNT_WORDS = re.compile(r"\b(?:rs|inr|rupees?|lakhs?|crores?|percent|per\s?cent)\b", re.I)
# Links, with or without a scheme, and markdown / HTML link syntax. A name followed by a
# path ("shop.example/deal") is a link whatever its ending.
_LINK = re.compile(
    r"https?://|www\.|\]\(|<\s*a\b|\b[a-z0-9-]+\.[a-z]{2,}/"
    r"|\b[a-z0-9-]+\.(?:com|in|co|net|org|io|shop|store|xyz|app|link|ly|online|site|example|dev|me|ai"
    r"|info|biz|cc|tk|ru|cn|pro|click|top|club)\b",
    re.I,
)


def _normalise_number(token: str) -> str:
    """'29,499' / '29499.0' / Devanagari digits -> one canonical form for comparison."""
    ascii_digits = "".join(str(unicodedata.digit(c)) if c.isdigit() else c for c in token)
    try:
        return format(Decimal(ascii_digits.replace(",", "")).normalize(), "f")
    except InvalidOperation:
        return ascii_digits


def _figures(text: str) -> list[tuple[str, str, str]]:
    """(symbol, canonical value, as written) for every ₹ amount and percentage in the text.
    Compared by value, so '₹23999' and '20.0%' equal '₹23,999' and '20%'."""
    out: list[tuple[str, str, str]] = []
    for m in _MONEY_OR_PERCENT.finditer(text):
        symbol = m.group(1) or m.group(4)
        number = m.group(2) or m.group(3)
        out.append((symbol, _normalise_number(number), m.group(0).strip()))
    return out


def _specs(text: str) -> set[str]:
    return {f"{_normalise_number(n)}{u.lower()}" for n, u in _SPEC.findall(text)}


def validate_narration(text: str, facts: dict[str, Any]) -> str | None:
    """Returns a rejection reason, or None when the text only uses given facts.

    Fails closed: anything that cannot be checked against the facts (a figure written in
    words, a specification, a bare number the facts do not contain, a link) sends the caller
    back to the deterministic template, which is always correct.
    """
    if _LINK.search(text):
        return "contains a URL"
    blob = json.dumps(facts, ensure_ascii=False)
    allowed_figures = {(s, v) for s, v, _ in _figures(blob)}
    for symbol, value, written in _figures(text):
        if (symbol, value) not in allowed_figures:
            return f"unsupported figure {written!r}"
    word = _AMOUNT_WORDS.search(text)
    if word:
        return f"figure written in words {word.group(0)!r}"
    allowed_specs = _specs(blob)
    for number, unit in _SPEC.findall(text):
        if f"{_normalise_number(number)}{unit.lower()}" not in allowed_specs:
            return f"unsupported specification {number + ' ' + unit!r}"
    allowed_numbers = {_normalise_number(m) for m in _ANY_NUMBER.findall(blob)}
    for token in _ANY_NUMBER.findall(text):
        if _normalise_number(token) not in allowed_numbers:
            return f"unsupported number {token!r}"
    return None


async def narrate(
    llm: StructuredLlm | None, facts: dict[str, Any], filter_note: str | None, *, enabled: bool
) -> NarrationResult:
    template = template_summary(facts, filter_note)
    if not enabled or llm is None or facts["result_count"] == 0:
        return NarrationResult(template, False, LlmUsage())
    try:
        result = await llm.generate(
            Narration,
            RESPONSE_SYSTEM,
            json.dumps({"facts": facts, "note": filter_note}, ensure_ascii=False),
            name="generate_response",
        )
    except LlmError as err:
        return NarrationResult(template, False, LlmUsage(), rejected_reason=f"llm unavailable: {err}"[:200])
    reason = validate_narration(result.data.summary, facts)
    if reason:
        return NarrationResult(template, False, result.usage, rejected_reason=reason)
    return NarrationResult(result.data.summary.strip(), True, result.usage)
