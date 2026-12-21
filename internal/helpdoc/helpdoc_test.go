package helpdoc_test

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/LongMorse/LongMorse/contracts"
	"github.com/LongMorse/LongMorse/internal/helpdoc"
)

func TestCompileUserGuideAndValidate(t *testing.T) {
	guidePath := filepath.Join("..", "..", "docs", "user", "guide.md")
	raw, err := os.ReadFile(guidePath)
	if err != nil {
		t.Fatalf("read user guide: %v", err)
	}

	compiledJSON, err := helpdoc.CompileAndValidate(raw, "en")
	if err != nil {
		t.Fatalf("CompileAndValidate(guide.md): %v", err)
	}

	v, err := contracts.NewValidator()
	if err != nil {
		t.Fatalf("NewValidator: %v", err)
	}
	if err := v.ValidateHelpDocument(compiledJSON); err != nil {
		t.Fatalf("ValidateHelpDocument: %v", err)
	}

	doc, err := helpdoc.CompileMarkdown(raw, "en")
	if err != nil {
		t.Fatalf("CompileMarkdown: %v", err)
	}
	if doc.Title != "LongMorse User Guide" {
		t.Fatalf("Title = %q, want LongMorse User Guide", doc.Title)
	}
	if len(doc.Intro) == 0 {
		t.Fatal("expected non-empty Intro before first ## heading")
	}
	if len(doc.Sections) < 4 {
		t.Fatalf("expected >= 4 sections, got %d", len(doc.Sections))
	}
	if !strings.Contains(string(compiledJSON), "☰") {
		t.Fatal("expected HTML entity &#9776; decoded to ☰")
	}
	for _, r := range collectHelpRuns(&doc) {
		if strings.Contains(r.Text, "**") {
			t.Fatalf("found unparsed bold marker in guide.md run: %+v", r)
		}
	}
}

func collectHelpRuns(doc *contracts.HelpDocument) []contracts.HelpRun {
	var all []contracts.HelpRun
	walkBlocks := func(blocks []contracts.HelpBlock) {
		for _, blk := range blocks {
			all = append(all, blk.Runs...)
			var walkItems func([]contracts.HelpListItem)
			walkItems = func(items []contracts.HelpListItem) {
				for _, item := range items {
					all = append(all, item.Runs...)
					if item.Children != nil {
						walkItems(item.Children.Items)
					}
				}
			}
			walkItems(blk.Items)
		}
	}
	walkBlocks(doc.Intro)
	for _, sec := range doc.Sections {
		walkBlocks(sec.Blocks)
	}
	return all
}

func TestCompileBoldWithInlineCode(t *testing.T) {
	md := []byte("## Controls\n\n" +
		"* **Location picker (`Choose reading`):** Switch Works.\n" +
		"* **`‹` / `›`:** Step.\n\n" +
		"Creates an **`(offline copy)`** thread. Expand in **Threads** and choose:\n")
	doc, err := helpdoc.CompileMarkdown(md, "en")
	if err != nil {
		t.Fatalf("CompileMarkdown: %v", err)
	}
	gotList := doc.Sections[0].Blocks[0].Items
	wantItem0 := []contracts.HelpRun{
		{Kind: "strong", Text: "Location picker ("},
		{Kind: "code", Text: "Choose reading"},
		{Kind: "strong", Text: "):"},
		{Kind: "text", Text: " Switch Works."},
	}
	if !reflect.DeepEqual(gotList[0].Runs, wantItem0) {
		t.Fatalf("item 0 runs = %+v, want %+v", gotList[0].Runs, wantItem0)
	}
	wantItem1 := []contracts.HelpRun{
		{Kind: "code", Text: "‹"},
		{Kind: "strong", Text: " / "},
		{Kind: "code", Text: "›"},
		{Kind: "strong", Text: ":"},
		{Kind: "text", Text: " Step."},
	}
	if !reflect.DeepEqual(gotList[1].Runs, wantItem1) {
		t.Fatalf("item 1 runs = %+v, want %+v", gotList[1].Runs, wantItem1)
	}
	gotPara := doc.Sections[0].Blocks[1].Runs
	wantPara := []contracts.HelpRun{
		{Kind: "text", Text: "Creates an "},
		{Kind: "code", Text: "(offline copy)"},
		{Kind: "text", Text: " thread. Expand in "},
		{Kind: "strong", Text: "Threads"},
		{Kind: "text", Text: " and choose:"},
	}
	if !reflect.DeepEqual(gotPara, wantPara) {
		t.Fatalf("paragraph runs = %+v, want %+v", gotPara, wantPara)
	}

	for _, bad := range []string{
		"## Bad Bold HTML\n\n**bad <b>tag</b>**",
		"## Bad Link HTML\n\n[bad <b>tag</b>](https://longmorse.net/)",
	} {
		if _, err := helpdoc.CompileMarkdown([]byte(bad), "en"); err == nil {
			t.Fatalf("expected raw HTML rejection for %q", bad)
		}
	}
}

func TestCompileRejectionsAndFeatures(t *testing.T) {
	md := []byte(`# Plugin Help

Intro line.

## Usage

1. First step with **bold** and ` + "`<AA>`" + `.
   * Nested bullet with [Docs](https://longmorse.net/).

> [!WARNING] Keep offline cache enabled.
`)
	compiled, err := helpdoc.CompileAndValidate(md, "en")
	if err != nil {
		t.Fatalf("CompileAndValidate: %v", err)
	}
	if !strings.Contains(string(compiled), `"kind": "note"`) || !strings.Contains(string(compiled), `"tone": "warning"`) {
		t.Fatalf("expected warning note in compiled JSON: %s", string(compiled))
	}

	for _, bad := range []string{
		"## Bad HTML\n\nHello <script>alert(1)</script> world.",
		"## Bad Link\n\nClick [here](javascript:alert(1)).",
		"## Bad HTTP\n\nClick [here](http://example.com).",
	} {
		if _, err := helpdoc.CompileMarkdown([]byte(bad), "en"); err == nil {
			t.Fatalf("expected error for %q", bad)
		}
	}
}
