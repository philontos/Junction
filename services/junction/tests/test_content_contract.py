"""Sanitized fixtures shared with the live TypeScript adapter, never private logs."""
import json
from pathlib import Path
from junction_adapters.parsers.blocks import content_blocks
from junction_adapters.parsers.common import ParseState


def test_shared_live_archive_content_contract():
    fixtures = Path(__file__).resolve().parents[3] / 'packages/agent-adapters/fixtures/content-contract.json'
    if not fixtures.exists():
        fixtures = Path(__file__).resolve().parents[1] / 'agent-adapters/fixtures/content-contract.json'
    for fixture in json.loads(fixtures.read_text()):
        block = content_blocks([fixture['native']], ParseState(), 1)[0].model_dump(exclude_none=True)
        for key, expected in fixture['expected'].items():
            assert block[key] == expected
