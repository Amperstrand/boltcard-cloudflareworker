"""Defect injection for the HIL harness: mutate a scratch copy, expect its tests to fail.

Usage (from the checkout root; nothing in the checkout is modified):

    python3 tests/hil/defect_injection.py [--keep]

An unmutated control run must pass first; every mutation below must then be killed by the
suite. A mutation counts as killed only when a test FAILS (pytest exit 1); a mutated copy
that cannot even be imported or collected is reported as invalid, not as a kill.
Exit status 0 means every mutation was killed. The runner only needs pytest and the
standard library: all bench tools are fakes and no network is reachable from the tests.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HIL_DIR = Path(__file__).resolve().parent

H = "test_harness_fakes.py"
P = "test_phone_fakes.py"
MUTATIONS = [
    ("M01 places never released", "bench.py",
     "                    self.release(place)\n                except CoordinatorError:\n                    pass\n",
     "                    pass\n                except CoordinatorError:\n                    pass\n",
     ["test_bench_fakes.py", H]),
    ("M02 identity mismatch accepted", "bench.py",
     'if not reported or reported.lower() == "unknown" or reported != expected:', "if False:",
     ["test_bench_fakes.py", H]),
    ("M03 post-acquire ownership check removed", "bench.py",
     "if self.username and self.username not in acquired:", "if False:", ["test_bench_fakes.py"]),
    ("M04 logcat window ignored", "phone.py",
     "return filter_logcat_after(out, mark)", "return out", ["test_phone_fakes.py", H]),
    ("M05 serial fallback accepts any attached device", "phone.py",
     'return attached if attached == self.serial else ""', "return attached or self.serial",
     ["test_phone_fakes.py"]),
    ("M06 sloppy start-button pattern", "verdicts.py",
     'START_BUTTON_PATTERN = r"Start NFC"', 'START_BUTTON_PATTERN = r"Start NFC|NFC:|Tap|Hold"', [H]),
    ("M07 permission tap accepts Block", "verdicts.py",
     'PERMISSION_ALLOW_PATTERN = r"^(Allow\\b.*|While using (?:the )?(?:app|site).*)$"',
     'PERMISSION_ALLOW_PATTERN = r"^(Block|Allow).*$"', [H]),
    ("M08 Worker not stopped after failed start", "site.py",
     "        except Exception:\n            self.stop()\n            raise\n        return self.base_url",
     "        except Exception:\n            raise\n        return self.base_url", ["test_site_fakes.py"]),
    ("M09 leak verdict ignores external dispatch", "verdicts.py",
     "    if external:\n        targets = sorted", "    if False and external:\n        targets = sorted", [H]),
    ("M10 hardware tests run without --hil", "conftest.py",
     'if item.get_closest_marker("hil") is not None:', "if False:",
     [f"{H}::test_hardware_tests_skip_by_default_without_hil_flag"]),
    ("M50 Worker port not pinned", "conftest.py",
     '        default=_env_int("HIL_WORKER_PORT", PINNED_WORKER_PORT),\n', '        default=_env_int("HIL_WORKER_PORT", 0),\n',
     [f"{H}::test_the_worker_is_asked_for_the_pinned_port_and_a_taken_one_stops_the_run"]),
    ("M11 network guard removed", "fakes.py",
     "    for name in names:\n        write_executable(guard_dir / name",
     "    for name in []:\n        write_executable(guard_dir / name",
     [f"{H}::test_network_guard_catches_an_unfaked_binary_invocation"]),
    ("M11b the log never cleared before the mark, the summary saying it was", "verdicts.py",
     "            logcat_clear = phone.clear_logcat()\n",
     '            logcat_clear = LogcatClear(cleared=True, output="", returncode=0)\n', [H]),
    ("M12 serial redaction disabled", "evidence.py",
     '            out = out.replace(clean, "<REDACTED_SERIAL>")', "            pass", [H]),
    ("M13 no tap observed counted as pass", "verdicts.py",
     '        status = "inconclusive"\n        reason = "no tap was observed by the page, the Worker, or Android',
     '        status = "pass"\n        reason = "no tap was observed by the page, the Worker, or Android', [H]),
    ("M14 dragged pytest rootdir accepted", "conftest.py",
     "    if rootdir == REPO_ROOT or REPO_ROOT in rootdir.parents:\n        return\n",
     "    if True:\n        return\n",
     [f"{H}::test_path_option_as_separate_argument_is_refused_before_touching_the_bench"]),
    ("M15 labgrid places acquired before bench lock", "bench.py",
     "    with bench_lock(lock_path, holder_label=holder_label, lg_username=lg_user) as active_lock:\n"
     "        with lg_client.hold_places(clean_places) as acquired:\n",
     "    with lg_client.hold_places(clean_places) as acquired:\n"
     "        with bench_lock(lock_path, holder_label=holder_label, lg_username=lg_user) as active_lock:\n",
     ["test_bench_fakes.py"]),
    ("M16 board console opened with data-terminal-ready asserted", "card_source_nucula.py",
     "    port.dtr = False\n", "    port.dtr = True\n", ["test_nucula_fakes.py"]),
    ("M17 board identity never checked", "card_source_nucula.py",
     '        raise BoardIdentityMismatchError("identity mismatch")', "        return", ["test_nucula_fakes.py"]),
    ("M18 console held by another process not reported", "card_source_nucula.py",
     "    holders = _remote_console_holders(port_path)\n    if holders:\n",
     "    holders = _remote_console_holders(port_path)\n    if False and holders:\n",
     ["test_nucula_fakes.py"]),
    ("M19 board settle skipped", "card_source_nucula.py",
     "            elif time.monotonic() - opened_at < settle_s:\n", "            elif False:\n",
     [f"test_nucula_fakes.py::test_the_remote_program_holds_every_command_until_the_board_settled"]),
    ("M20 card data not redacted in evidence", "evidence.py",
     "    out = _CARD_PARAM_RE.sub(_replace_card_param, text)\n", "    out = text\n",
     ["test_evidence_fakes.py", "test_nucula_fakes.py", H]),
    ("M21 card APDU allow-list disabled", "card_source_acr.py",
     '    raise RefusedApduError("refused an APDU that is not on the read-only allow-list")', "    return",
     ["test_acr_fakes.py"]),
    ("M22 board presents something other than the card's stored message", "card_source_nucula.py",
     '            return f"nfc ndef {message_hex}"', '            return "nfc ndef " + message_hex[:-2]',
     ["test_nucula_fakes.py", H]),
    ("M23 presentation confirmed without the board's answer", "card_source_nucula.py",
     '        answer = next((text for text in lines if text.startswith("presenting ")), None)',
     '        answer = "presenting"', ["test_nucula_fakes.py"]),
    ("M24 board place never held", "card_source_nucula.py",
     "            self._stack.enter_context(self.labgrid_client.hold_places([self.settings.place]))\n", "            pass\n",
     ["test_nucula_fakes.py", H]),
    ("M25 board console never closed", "card_source_nucula.py",
     "                self.console.close()\n", "                pass\n", ["test_nucula_fakes.py", H]),
    ("M26 ACR place held by another lane ignored", "card_source_acr.py",
     '            if holder:\n                raise PlaceBusyError(self.acr_place, holder, "required to read the real card")',
     '            if False:\n                raise PlaceBusyError(self.acr_place, holder, "required to read the real card")',
     ["test_acr_fakes.py"]),
    ("M27 full card identifiers kept inside the checkout", "card_source_acr.py",
     "        if checkout_path(self.identifiers_file):", "        if False:", ["test_acr_fakes.py"]),
    ("M28 stale tabs of earlier runs never closed", "verdicts.py",
     '        notes["stale_tabs_closed"] = phone.close_stale_tabs(config.cdp_port, url_prefix=site.base_url)\n',
     '        notes["stale_tabs_closed"] = 0\n',
     [f"{H}::test_stale_tabs_are_closed_and_the_permission_granted_before_the_page_is_opened",
      f"{H}::test_end_to_end_hil_run_with_a_stale_frozen_tab_and_a_permission_still_to_grant"]),
    ("M29 NFC permission never granted", "verdicts.py",
     "        grant = phone.grant_nfc_permission(config.cdp_port, origin=site.base_url)\n",
     '        grant = {"origin": site.base_url, "granted": ["nfc"]}\n',
     [f"{H}::test_a_page_on_a_fresh_address_holds_only_after_the_permission_is_granted",
      f"{H}::test_end_to_end_hil_run_with_a_stale_frozen_tab_and_a_permission_still_to_grant"]),
    ("M30 refused permission grant ignored", "cdp.py",
     "    if error:\n        raise CdpError(f\"Browser.grantPermissions was refused:",
     "    if False:\n        raise CdpError(f\"Browser.grantPermissions was refused:",
     [f"{P}::test_a_refused_permission_grant_is_an_error_that_names_the_refusal"]),
    ("M31 tab of a longer port counted as the harness's address", "cdp.py",
     '    return url == url_prefix or url.startswith(url_prefix.rstrip("/") + "/")',
     "    return url.startswith(url_prefix)",
     [f"{P}::test_stale_tabs_of_the_harness_address_are_closed_and_nothing_else"]),
    ("M32 reader takes the first tab that answers, hidden or not", "cdp.py",
     '            if _visibility(reply) == "visible":\n                return found\n',
     "            return found\n",
     [f"{P}::test_reader_prefers_the_visible_tab_over_a_hidden_tab_that_answers"]),
    ("M33 only the newest tab is tried", "cdp.py",
     "        for target in candidates[-max_candidates:]:\n", "        for target in candidates[-1:]:\n",
     [f"{P}::test_reader_takes_the_tab_that_is_visible_and_answers_and_skips_a_frozen_one"]),
    ("M34 reader does not retry when nothing answers", "cdp.py",
     "    for attempt in range(1, max(1, attempts) + 1):\n", "    for attempt in range(1, 2):\n",
     [f"{P}::test_reader_retries_when_a_tab_answers_only_on_a_later_attempt"]),
    ("M35 covering tab never closed", "verdicts.py",
     "        return phone.close_covering_tabs(cdp_port, url_prefix=url_prefix)",
     "        return 0",
     [f"{H}::test_a_covering_tab_is_closed_and_the_drop_is_still_reported"]),
    ("M36 covering tab closed behind an app too", "verdicts.py",
     "    if sample.foreground_app != browser_package:\n        return 0\n",
     "    if False:\n        return 0\n",
     [f"{H}::test_nothing_is_closed_when_the_page_is_hidden_behind_an_app"]),
    ("M37 NFC service witness ignored", "verdicts.py",
     "            and self.nfc_reader_mode is not False\n", "",
     [f"{H}::test_sample_is_held_only_while_the_nfc_service_does_not_say_reader_mode_is_off"]),
    ("M38 a page that already holds the reader is tapped again", "verdicts.py",
     "        if _page_holds_reader(phone, cdp_port=config.cdp_port, url_prefix=site.base_url):\n",
     "        if False:\n",
     [f"{H}::test_scenario_produces_the_expected_three_verdicts[covered]"]),
    ("M39 page not waited for before the card is presented", "verdicts.py",
     "        while not live.is_held(config.browser_package) and monotonic_fn() < live_deadline:\n",
     "        while False:\n",
     [f"{H}::test_reader_that_never_holds_fails_after_the_start_timeout"]),
    ("M40 card presented although the page refuses its address", "card_source_nucula.py",
     "            check_tap_address(bytes.fromhex(message_hex))\n", "            pass\n",
     ["test_nucula_fakes.py", H]),
    ("M41 refused card address quoted in full", "card_source_acr.py",
     "    described = describe_url(first)\n", "    described = first\n", ["test_acr_fakes.py"]),
    ("M42 http and https identifier codes swapped", "card_source_acr.py",
     '    "http://",\n    "https://",\n', '    "https://",\n    "http://",\n', ["test_acr_fakes.py"]),
    ("M43 only the first record of a message is looked at", "card_source_acr.py",
     "    for tnf, type_name, record_id, payload in _ndef_records(raw):\n",
     "    for tnf, type_name, record_id, payload in _ndef_records(raw)[:1]:\n", ["test_acr_fakes.py"]),
    ("M44 address scheme matched with its case", "card_source_acr.py",
     "        if address.lower().startswith(ACCEPTED_TAP_SCHEMES):\n", "        if address.startswith(ACCEPTED_TAP_SCHEMES):\n",
     ["test_acr_fakes.py"]),
    ("M45 the page's own refusal sentence not pinned to the page", "card_source_acr.py",
     'PAGE_REFUSAL_MARKER = "NDEF URL extraction failed"', 'PAGE_REFUSAL_MARKER = "NDEF extraction failed"',
     ["test_acr_fakes.py", H]),
    ("M46 a card that was not presented counted as no tap", "verdicts.py",
     '    if not_presented:\n        status = "fail"\n        reason = f"the card was not presented, so no tap could arrive: {not_presented}"\n',
     '    if False:\n        status = "fail"\n        reason = f"the card was not presented, so no tap could arrive: {not_presented}"\n',
     [H]),
    ("M47 the page's refusal of the tag ignored", "verdicts.py",
     "    page_refused_tag = any(PAGE_REFUSAL_MARKER in message for message in client_messages)\n", "    page_refused_tag = False\n",
     [H]),
    ("M48 the page's reports read from the whole Worker log, not the tap window", "verdicts.py",
     "            for message in find_client_messages(extract_log_delta(before_worker_log, after_worker_log))\n",
     "            for message in find_client_messages(after_worker_log)\n",
     [f"{H}::test_a_report_from_before_the_tap_window_is_not_blamed_on_the_tap"]),
    ("M49 leak judged a pass although no card was presented", "verdicts.py",
     '    elif not_presented:\n        # nothing was presented', '    elif False:\n        # nothing was presented', [H]),
    ("M51 leak verdict passes on a log that says nothing about NFC", "verdicts.py",
     "    elif tap_observed and logcat.is_witness() and (window is None or window.sound):\n", "    elif tap_observed:\n", [H]),
    ("M52 Worker log that could not be read taken for an empty one", "site.py",
     "            raise SiteError(f\"the Worker's request log could not be read (exit {res.returncode}): {detail}\")\n",
     '            return ""\n',
     ["test_site_fakes.py", f"{H}::test_an_unread_worker_log_counts_no_card_request_as_the_tap"]),
    ("M53 summary claims the Android log as witness of a verdict that did not pass", "verdicts.py",
     "        notes[\"tag_leak_witness\"] = {key: verdict_leak.evidence[key] for key in LEAK_WITNESS_KEYS}\n",
     '        notes["tag_leak_witness"] = {**{key: verdict_leak.evidence[key] for key in LEAK_WITNESS_KEYS}, "no_dispatch_witness": "android logcat"}\n',
     [f"{H}::test_the_summary_says_what_the_leak_verdict_rested_on"]),
    ("M54 log that could not be read reported as a log without NFC lines", "verdicts.py",
     "            logcat_report = parse_nfc_logcat(logcat_text, read_error=logcat_read_error)\n",
     "            logcat_report = parse_nfc_logcat(logcat_text)\n",
     [H]),
     ("M55 image written although the page is not the visible tab", "verdicts.py",
      '            if scan.visibility != "visible":\n', "            if False:\n", [H]),
     ("M56 image written although card data is still shown", "verdicts.py",
      "            if scan.remaining:\n", "            if False:\n", [H]),
     ("M57 image written although the page could not be read", "verdicts.py",
      '            reason=f"the page could not be read before the capture: {redact_report(str(exc), extra_tokens=evidence.redact_tokens)}",\n'
      "        )\n        shots.append(entry)\n        return\n",
      '            reason=f"the page could not be read before the capture: {redact_report(str(exc), extra_tokens=evidence.redact_tokens)}",\n'
      "        )\n        sleep_fn(settle_s)\n        taken.append(phone.screenshot(evidence.screenshot_path(filename)))\n"
      "        entry.update(written=True, card_data_hidden=0, card_data_scans=1)\n        shots.append(entry)\n        return\n",
      [H]),
     ("M58 a tab of another address closed as a covering tab", "cdp.py",
      "        if t.is_page and not _is_of(t.url, url_prefix) and _is_own_page(t.url)\n",
      "        if t.is_page and not _is_of(t.url, url_prefix)\n",
      [f"{P}::test_a_tab_of_another_address_is_neither_probed_nor_closed_as_a_covering_tab"]),
     ("M59 this phone's page by its IPv6 name not looked for in front of the page", "cdp.py",
      '_COVERING_TAB_HOSTS = ("127.0.0.1", "localhost", "::1")\n',
      '_COVERING_TAB_HOSTS = ("127.0.0.1", "localhost")\n',
      [f"{P}::test_a_tab_of_another_address_is_neither_probed_nor_closed_as_a_covering_tab"]),
     ("M60 a page without a port taken for this phone's", "cdp.py",
      '    return parsed.scheme in ("http", "https") and parsed.hostname in _COVERING_TAB_HOSTS and bool(port)\n',
      '    return parsed.scheme in ("http", "https") and parsed.hostname in _COVERING_TAB_HOSTS\n',
      [f"{P}::test_a_tab_of_another_address_is_neither_probed_nor_closed_as_a_covering_tab"]),
     ("M61 Worker command output over ssh that is not UTF-8 crashes the read", "site.py",
      '                [*self._ssh_base(), full_cmd],\n                capture_output=True,\n                encoding="utf-8",\n                errors="replace",\n',
      '                [*self._ssh_base(), full_cmd],\n                capture_output=True,\n                text=True,\n',
      ["test_site_fakes.py::test_site_command_output_that_is_not_utf8_is_decoded_with_replacement"]),
     ("M62 a local Worker command's output that is not UTF-8 crashes the read", "site.py",
      '                list(cmd),\n                cwd=cwd,\n                env=run_env,\n                capture_output=True,\n                encoding="utf-8",\n                errors="replace",\n',
      '                list(cmd),\n                cwd=cwd,\n                env=run_env,\n                capture_output=True,\n                text=True,\n',
      ["test_site_fakes.py::test_site_command_output_that_is_not_utf8_is_decoded_with_replacement"]),
     ("M63 card reader answer over ssh that is not UTF-8 crashes the read", "card_source_acr.py",
      '                input=json.dumps(request) + "\\n",\n                capture_output=True,\n                encoding="utf-8",\n                errors="replace",\n',
      '                input=json.dumps(request) + "\\n",\n                capture_output=True,\n                text=True,\n',
      ["test_acr_fakes.py::test_reader_answer_over_ssh_that_is_not_utf8_is_still_read"]),
     ("M64 relay bridge read over ssh that is not UTF-8 crashes the health check", "card_source.py",
      '                capture_output=True,\n                encoding="utf-8",\n                errors="replace",\n                timeout=timeout,\n',
      '                capture_output=True,\n                text=True,\n                timeout=timeout,\n',
      ["test_card_source_fakes.py::test_relay_ssh_output_that_is_not_utf8_is_decoded_with_replacement"]),
     ("M65 command constants without their specification cited", "card_source_acr.py",
      '# - NFC Forum, "Type 4 Tag Specification", version 1.2 (Technical Specification Release 2021),\n', "",
      ["test_acr_fakes.py::test_the_command_constants_cite_their_specifications"]),
     ("M66 board serial written to evidence among the resolved options", "conftest.py",
      "        resolved[name] = bool(value) if name in NOT_WRITTEN_OPTIONS else value\n", "        resolved[name] = value\n",
      [H]),
     ("M67 summary without the options the run resolved", "verdicts.py",
      '                "options": dict(options or {}),\n', '                "options": {},\n',
      [H]),
     ("M68 an option left out of the names kept in a run's evidence", "conftest.py",
      '    "--board-place",\n    "--board-serial",\n', '    "--board-place",\n', [H]),
     ("M69 an absolute-URI record read only when its type is the literal name of its kind", "card_source_acr.py",
      "        elif tnf == 0x03 and (type_name or payload):\n", '        elif tnf == 0x03 and type_name == b"absolute-url":\n',
      ["test_acr_fakes.py"]),
     ("M70 an absolute-URI record read from its payload before its type", "card_source_acr.py",
      "        return _utf8(type_name or payload)\n", "        return _utf8(payload or type_name)\n",
      ["test_acr_fakes.py"]),
     ("M71 the page not looked at again after the settle", "verdicts.py",
      "            again = phone.scan_card_data(cdp_port, url_prefix=url_prefix)\n", "            again = scan\n",
      [f"{H}::test_keys_the_page_renders_inside_the_settle_are_hidden_before_the_image_is_written",
       f"{H}::test_no_image_is_written_when_the_page_cannot_be_looked_at_again_after_the_settle",
       f"{H}::test_screenshots_of_the_fake_stack_are_hidden_before_capture_through_the_real_module"]),
     ("M72 new card data found after the settle ignored", "verdicts.py",
      "            grew = again.hidden > scan.hidden\n", "            grew = False\n",
      [f"{H}::test_keys_the_page_renders_inside_the_settle_are_hidden_before_the_image_is_written",
       f"{H}::test_no_image_is_written_while_the_page_keeps_showing_new_card_data"]),
     ("M73 the port of a listed address read outside the guard", "cdp.py",
      '        parsed = urllib.parse.urlparse(url or "")\n        port = parsed.port\n    except ValueError:\n        return False\n',
      '        parsed = urllib.parse.urlparse(url or "")\n    except ValueError:\n        return False\n    port = parsed.port\n',
      [f"{P}::test_an_address_that_gives_no_port_makes_a_tab_no_candidate"]),
     ("M74 a refused card address masked like plain text, a run of hex in its path kept", "verdicts.py",
      "            not_presented = redact_report(str(exc), extra_tokens=evidence.redact_tokens, limit=REFUSED_ADDRESS_REPORT_LIMIT)\n",
      "            not_presented = redact_text(str(exc))\n",
      [f"{H}::test_a_refused_cards_address_reaches_the_verdict_masked_and_whole"]),
     ("M75 a refused card address cut at a report's usual bound, the fix lost", "verdicts.py",
      "            not_presented = redact_report(str(exc), extra_tokens=evidence.redact_tokens, limit=REFUSED_ADDRESS_REPORT_LIMIT)\n",
      "            not_presented = redact_report(str(exc), extra_tokens=evidence.redact_tokens)\n",
      [f"{H}::test_a_refused_cards_address_reaches_the_verdict_masked_and_whole"]),
      ("M76 the page's own containers of card data not in the injected style", "phone.py",
       'CARD_DATA_CONTAINERS = (\n'
       '    "pub-keys", "priv-keys", "undep-keys", "ndef-raw", "pub-uid-display",\n'
       '    "priv-uid-display", "priv-ndef", "pub-ndef", "undep-uid-display", "term-uid-display", "wiped-uid-display",\n'
       ')\n',
       "CARD_DATA_CONTAINERS = ()\n",
       [f"{P}::test_the_injected_style_hides_the_pages_own_containers_whatever_their_content_at_every_look",
        f"{P}::test_the_hidden_containers_are_the_pages_own_and_hold_no_control_the_harness_taps"]),
      ("M77 the style withheld while the content rule finds nothing", "phone.py",
       "  if (!document.getElementById(styleId)) {\n",
       "  if (marked.size && !document.getElementById(styleId)) {\n",
       [f"{P}::test_the_injected_style_hides_the_pages_own_containers_whatever_their_content_at_every_look"]),
      ("M78 the port of the harness's own address read outside the guard", "cdp.py",
       "    try:\n        port = parsed.port\n    except ValueError:\n        port = None\n", "    port = parsed.port\n",
       [f"{P}::test_a_harness_address_whose_port_is_not_a_number_is_refused_like_any_other_address"]),
      ("M79 the port of the debugger socket's address read outside the guard", "cdp.py",
       "    try:\n        ws_port = parsed.port or port\n"
       "    except ValueError as exc:\n"
       '        raise CdpError(f"CDP WebSocket address has no usable port: {ws_url!r}") from exc\n',
       "    ws_port = parsed.port or port\n",
       [f"{P}::test_a_browser_socket_address_whose_port_is_not_a_number_is_the_modules_own_error"]),
      ("M80 the private view's raw tap left out of the injected style", "phone.py",
       '"priv-ndef", ', "",
        [f"{P}::test_the_injected_style_hides_the_pages_own_containers_whatever_their_content_at_every_look",
         f"{P}::test_the_hidden_containers_are_the_pages_own_and_hold_no_control_the_harness_taps"]),
      ("M81 a card library failure escapes the reader session as a trace-back", "acr_capture.py",
       "    except Exception as exc:\n"
       '        detail = " ".join(str(exc).split())[:CARD_LIBRARY_ERROR_LIMIT] or "no detail from the card library"\n'
       '        raise CardLibraryError(f"{stage} failed ({type(exc).__name__}): {detail}") from exc\n',
       "    except Exception as exc:\n        raise exc from None\n",
       ["test_acr_capture.py::test_a_card_library_failure_ends_in_one_clean_error_line",
        "test_acr_capture.py::test_standalone_handoff_with_no_card_ends_in_one_clean_error_line"]),
      ("M82 the cause left out of a card library failure's error line", "acr_capture.py",
       'raise CardLibraryError(f"{stage} failed ({type(exc).__name__}): {detail}") from exc\n',
       'raise CardLibraryError(f"{stage} failed ({type(exc).__name__})") from exc\n',
       ["test_acr_capture.py::test_a_card_library_failure_ends_in_one_clean_error_line",
        "test_acr_capture.py::test_standalone_handoff_with_no_card_ends_in_one_clean_error_line"]),
      ("M83 a malformed --versions value ends in a trace-back", "card_keys.py",
       "        try:\n"
       "            ver = int(item, 10)\n"
       "        except ValueError:\n"
       '            raise CardKeyError(f"malformed --versions value: item {position} is not a decimal integer") from None\n',
       "        ver = int(item, 10)\n",
       ["test_card_keys.py::test_cli_verify_with_a_malformed_versions_value_ends_in_one_clean_error_line"]),
       ("M84 a malformed --versions value quoted in the error line", "card_keys.py",
        'raise CardKeyError(f"malformed --versions value: item {position} is not a decimal integer") from None\n',
        'raise CardKeyError(f"malformed --versions value: item {position} is not a decimal integer: {item!r}") from None\n',
        ["test_card_keys.py::test_cli_verify_with_a_malformed_versions_value_ends_in_one_clean_error_line"]),
     ("M85 an unmarked read falls back to a bounded tail of the log", "phone.py",
      '        return self._adb("shell", "logcat", "-d", "-v", "epoch", timeout=timeout).text\n',
      '        return self._adb("shell", "logcat", "-d", "-v", "epoch", "-t", "500", timeout=timeout).text\n', [P]),
     ("M86 the mark read's own answer left out of the evidence", "verdicts.py",
      "            mark_read=redact_report(logcat_mark.read, extra_tokens=evidence.redact_tokens),\n",
      '            mark_read="",\n', [H]),
     ("M87 a window that cannot be bounded to the tap taken for a witness", "verdicts.py",
      "    elif tap_observed and logcat.is_witness() and (window is None or window.sound):\n",
      "    elif tap_observed and logcat.is_witness() and (window is None or window.sound or not window.clear.cleared):\n",
      [f"{H}::test_a_window_that_cannot_be_bounded_to_the_tap_is_no_witness"]),
     ("M88 the window's kept text not masked", "evidence.py",
      '        text = "\\n".join(redact_log_line(line, extra_tokens=self._redact_tokens) for line in kept)\n',
      '        text = "\\n".join(kept)\n',
      ["test_evidence_fakes.py", f"{H}::test_the_windows_text_is_kept_masked_and_bounded"]),
     ("M89 the window's kept text not bounded", "evidence.py",
      "        kept = list(lines[:LOGCAT_WINDOW_KEEP_LINES])\n",
      "        kept = list(lines)\n",
      ["test_evidence_fakes.py", f"{H}::test_the_windows_text_is_kept_masked_and_bounded"]),
     ("M90 the NFC logging flags left out of the reason of a silent window", "verdicts.py",
      "                reason += f\"; the phone's NFC logging flags as read under the lease: {nfc_logging_flags.summary()}\"\n",
      "                pass\n",
      [f"{H}::test_a_silent_window_names_the_phones_nfc_logging_flags_and_writes_nothing"]),
     ("M91 the NFC logging flags said read and never read", "verdicts.py",
      "                nfc_logging_flags = phone.nfc_logging_flags()\n",
      '                nfc_logging_flags = NfcLoggingFlags.unread("not read")\n',
      [f"{H}::test_a_silent_window_names_the_phones_nfc_logging_flags_and_writes_nothing"]),
     ]

# repository files outside tests/hil that a test reads as an outside oracle
READ_FROM_REPO = (
    "scripts/pcscd-bridge.py",  # the outside encoder of a stored message
    "static/js/nfc.js",  # the login page's address rule and its refusal sentence
    "static/js/login.js",  # the schemes the login page accepts, and the containers it fills with card data
    "templates/loginPage.ts",  # the login page's containers of card data, empty from load
    "scripts/dev/lib.mjs",  # the dev script's port pool
    "tests/conformance/ntag424-vectors/vectors.json",  # the canonical vectors of the key derivation
)


SCRATCH = Path(tempfile.mkdtemp(prefix="hil-defect-injection-"))


def run(label: str, mutation: tuple | None) -> int:
    work = SCRATCH / label.split()[0]
    if work.exists():
        shutil.rmtree(work)
    (work / "tests").mkdir(parents=True)
    for relative in READ_FROM_REPO:
        (work / relative).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(HIL_DIR.parents[1] / relative, work / relative)
    shutil.copytree(HIL_DIR, work / "tests" / "hil", ignore=shutil.ignore_patterns("__pycache__"))
    tests = [
        "test_bench_fakes.py", "test_phone_fakes.py", "test_site_fakes.py", "test_card_source_fakes.py",
        "test_acr_fakes.py", "test_nucula_fakes.py", "test_evidence_fakes.py", H,
    ]
    if mutation is not None:
        name, filename, old, new, tests = mutation
        target = work / "tests" / "hil" / filename
        text = target.read_text(encoding="utf-8")
        if text.count(old) != 1:
            print(f"!! {label}: mutation site found {text.count(old)}x in {filename}")
            return 99
        target.write_text(text.replace(old, new), encoding="utf-8")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
    proc = subprocess.run(
        [sys.executable, "-m", "pytest", *(f"tests/hil/{t}" for t in tests), "-q", "-x", "-p", "no:cacheprovider", "--tb=line"],
        cwd=str(work), env=env, capture_output=True, text=True, timeout=900,
    )
    tail = [line for line in proc.stdout.splitlines() if line.strip()][-1:] or ["<no output>"]
    if proc.returncode != 0:
        tail += [line for line in proc.stdout.splitlines() if line.startswith(("FAILED", "ERROR"))][:1]
        tail += [line[:160] for line in proc.stderr.splitlines() if line.startswith("ERROR")][:1]
    print(f"{label}: exit={proc.returncode} {tail[0]}")
    return proc.returncode


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--keep", action="store_true", help="keep the scratch copies for inspection")
    args = parser.parse_args()
    print(f"scratch: {SCRATCH}")
    control = run("CONTROL unmutated copy (must pass)", None)
    if control != 0:
        print("!! control run failed; aborting")
        return 2
    survivors: list[str] = []
    invalid: list[str] = []
    for mutation in MUTATIONS:
        code = run(mutation[0], mutation)
        if code == 0:
            survivors.append(mutation[0])
        elif code != 1:
            invalid.append(f"{mutation[0]} (pytest exit {code})")
    killed = len(MUTATIONS) - len(survivors) - len(invalid)
    print(f"RESULT: {killed}/{len(MUTATIONS)} mutations killed")
    if survivors:
        print("SURVIVED: " + "; ".join(survivors))
    if invalid:
        print("INVALID (not a test failure): " + "; ".join(invalid))
    if not args.keep:
        shutil.rmtree(SCRATCH, ignore_errors=True)
    return 1 if survivors or invalid else 0


if __name__ == "__main__":
    sys.exit(main())
