// Package helpdoc compiles a strict Markdown subset into validated HelpDocument v1 JSON.
package helpdoc

import (
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"strings"

	"github.com/LongMorse/LongMorse/contracts"
)

// MaxHelpDocumentBytes bounds compiled HelpDocument JSON payloads (64 KiB).
const MaxHelpDocumentBytes = 64 * 1024

var (
	bcp47Re     = regexp.MustCompile(`^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$`)
	atxHeadRe   = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*$`)
	listItemRe  = regexp.MustCompile(`^(\s*)(?:[*+-]|\d+\.)\s+(.+)$`)
	orderedRe   = regexp.MustCompile(`^\s*\d+\.`)
	rawHTMLRe   = regexp.MustCompile(`</?[a-zA-Z][^>]*>`)
	noteTagRe   = regexp.MustCompile(`^\[!(NOTE|WARNING)\]\s*(.*)$`)
	nonSlugRe   = regexp.MustCompile(`[^a-z0-9]+`)
	escapedMdRe = regexp.MustCompile(`\\([\\*` + "`" + `_{}\[\]()#+\-.!])`)
)

type listLevel struct {
	indent  int
	ordered bool
	items   []contracts.HelpListItem
}

type mdBuilder struct {
	doc          contracts.HelpDocument
	hasTitle     bool
	curSection   *contracts.HelpSection
	paraLines    []string
	listStack    []*listLevel
	noteTone     string
	noteLines    []string
	sectionSlugs map[string]int
}

// CompileMarkdown converts a Markdown document into a HelpDocument struct.
func CompileMarkdown(raw []byte, lang string) (contracts.HelpDocument, error) {
	lang = strings.TrimSpace(lang)
	if !bcp47Re.MatchString(lang) {
		return contracts.HelpDocument{}, fmt.Errorf("invalid BCP-47 language tag %q", lang)
	}

	b := &mdBuilder{
		doc: contracts.HelpDocument{
			SchemaVersion: 1,
			Language:      lang,
			Sections:      []contracts.HelpSection{},
		},
		sectionSlugs: make(map[string]int),
	}

	normalized := strings.ReplaceAll(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\r", "\n")
	for lineIdx, line := range strings.Split(normalized, "\n") {
		if err := b.processLine(lineIdx+1, line); err != nil {
			return contracts.HelpDocument{}, err
		}
	}
	if err := b.flushAll(); err != nil {
		return contracts.HelpDocument{}, err
	}
	return b.doc, nil
}

// CompileAndValidate compiles Markdown into indented HelpDocument JSON and validates
// schema conformance and the 64 KiB payload size cap.
func CompileAndValidate(raw []byte, lang string) ([]byte, error) {
	doc, err := CompileMarkdown(raw, lang)
	if err != nil {
		return nil, err
	}
	encoded, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("encode HelpDocument JSON: %w", err)
	}
	encoded = append(encoded, '\n')
	if len(encoded) > MaxHelpDocumentBytes {
		return nil, fmt.Errorf("HelpDocument JSON exceeded %d bytes (%d bytes)", MaxHelpDocumentBytes, len(encoded))
	}
	v, err := contracts.NewValidator()
	if err != nil {
		return nil, err
	}
	if err := v.ValidateHelpDocument(encoded); err != nil {
		return nil, err
	}
	return encoded, nil
}

func (b *mdBuilder) appendBlock(blk contracts.HelpBlock) {
	if b.curSection != nil {
		b.curSection.Blocks = append(b.curSection.Blocks, blk)
		return
	}
	b.doc.Intro = append(b.doc.Intro, blk)
}

func (b *mdBuilder) flushAll() error {
	if err := b.flushParagraph(); err != nil {
		return err
	}
	if err := b.flushNote(); err != nil {
		return err
	}
	b.flushLists()
	return nil
}

func (b *mdBuilder) flushParagraph() error {
	if len(b.paraLines) == 0 {
		return nil
	}
	text := strings.Join(b.paraLines, " ")
	b.paraLines = nil
	runs, err := parseInlineRuns(text)
	if err != nil {
		return err
	}
	if len(runs) > 0 {
		b.appendBlock(contracts.HelpBlock{Kind: "paragraph", Runs: runs})
	}
	return nil
}

func (b *mdBuilder) flushNote() error {
	if len(b.noteLines) == 0 {
		return nil
	}
	text := strings.TrimSpace(strings.Join(b.noteLines, " "))
	tone := b.noteTone
	if tone == "" {
		tone = "info"
	}
	b.noteLines = nil
	b.noteTone = ""
	if text == "" {
		return nil
	}
	runs, err := parseInlineRuns(text)
	if err != nil {
		return err
	}
	b.appendBlock(contracts.HelpBlock{Kind: "note", Tone: tone, Runs: runs})
	return nil
}

func (b *mdBuilder) flushLists() {
	b.collapseListsTo(0)
	if len(b.listStack) == 0 {
		return
	}
	root := b.listStack[0]
	b.listStack = nil
	if len(root.items) > 0 {
		ordered := root.ordered
		b.appendBlock(contracts.HelpBlock{
			Kind:    "list",
			Ordered: &ordered,
			Items:   root.items,
		})
	}
}

func (b *mdBuilder) collapseListsTo(targetDepth int) {
	for len(b.listStack) > targetDepth {
		if len(b.listStack) == 1 {
			break
		}
		child := b.listStack[len(b.listStack)-1]
		b.listStack = b.listStack[:len(b.listStack)-1]
		parent := b.listStack[len(b.listStack)-1]
		if len(parent.items) > 0 && len(child.items) > 0 {
			parent.items[len(parent.items)-1].Children = &contracts.HelpSublist{
				Ordered: child.ordered,
				Items:   child.items,
			}
		}
	}
}

func (b *mdBuilder) processLine(lineNo int, rawLine string) error {
	trimmed := strings.TrimSpace(rawLine)
	if trimmed == "" {
		return b.flushAll()
	}
	if isHorizontalRule(rawLine) {
		return b.flushAll()
	}
	if m := atxHeadRe.FindStringSubmatch(rawLine); m != nil {
		return b.handleHeading(lineNo, len(m[1]), m[2])
	}
	if strings.HasPrefix(trimmed, ">") {
		return b.handleQuoteLine(lineNo, trimmed)
	}
	if err := b.flushNote(); err != nil {
		return fmt.Errorf("line %d: %w", lineNo, err)
	}
	if m := listItemRe.FindStringSubmatch(rawLine); m != nil {
		return b.handleListLine(lineNo, m[1], orderedRe.MatchString(rawLine), m[2])
	}
	if len(b.listStack) > 0 {
		b.flushLists()
	}
	b.paraLines = append(b.paraLines, trimmed)
	return nil
}

func (b *mdBuilder) handleHeading(lineNo, level int, rawTitle string) error {
	if err := b.flushAll(); err != nil {
		return fmt.Errorf("line %d: %w", lineNo, err)
	}
	if rawHTMLRe.MatchString(rawTitle) {
		return fmt.Errorf("line %d: raw HTML is not allowed in headings", lineNo)
	}
	clean := cleanPlainText(rawTitle)
	if clean == "" {
		return nil
	}
	if level == 1 && !b.hasTitle && len(b.doc.Intro) == 0 && len(b.doc.Sections) == 0 {
		b.doc.Title = clean
		b.hasTitle = true
		return nil
	}
	if level <= 2 {
		b.doc.Sections = append(b.doc.Sections, contracts.HelpSection{
			ID:     b.uniqueSlug(clean),
			Title:  clean,
			Blocks: []contracts.HelpBlock{},
		})
		b.curSection = &b.doc.Sections[len(b.doc.Sections)-1]
		return nil
	}
	b.appendBlock(contracts.HelpBlock{
		Kind: "paragraph",
		Runs: []contracts.HelpRun{{Kind: "strong", Text: clean}},
	})
	return nil
}

func (b *mdBuilder) handleQuoteLine(lineNo int, trimmed string) error {
	if err := b.flushParagraph(); err != nil {
		return fmt.Errorf("line %d: %w", lineNo, err)
	}
	b.flushLists()
	inner := strings.TrimSpace(strings.TrimPrefix(trimmed, ">"))
	if len(b.noteLines) == 0 {
		b.noteTone, inner = parseNoteStart(inner)
	}
	if inner != "" {
		b.noteLines = append(b.noteLines, inner)
	}
	return nil
}

func parseNoteStart(inner string) (string, string) {
	m := noteTagRe.FindStringSubmatch(inner)
	if m == nil {
		return "info", inner
	}
	if m[1] == "WARNING" {
		return "warning", strings.TrimSpace(m[2])
	}
	return "info", strings.TrimSpace(m[2])
}

func (b *mdBuilder) handleListLine(lineNo int, leadingWS string, ordered bool, body string) error {
	if err := b.flushParagraph(); err != nil {
		return fmt.Errorf("line %d: %w", lineNo, err)
	}
	indent := len(strings.ReplaceAll(leadingWS, "\t", "    "))
	runs, err := parseInlineRuns(body)
	if err != nil {
		return fmt.Errorf("line %d: %w", lineNo, err)
	}
	if len(runs) == 0 {
		return nil
	}
	item := contracts.HelpListItem{Runs: runs}

	for len(b.listStack) > 1 && indent < b.listStack[len(b.listStack)-1].indent {
		b.collapseListsTo(len(b.listStack) - 1)
	}
	if len(b.listStack) == 0 || indent > b.listStack[len(b.listStack)-1].indent {
		b.listStack = append(b.listStack, &listLevel{indent: indent, ordered: ordered})
	} else if b.listStack[len(b.listStack)-1].ordered != ordered && len(b.listStack) == 1 {
		b.flushLists()
		b.listStack = append(b.listStack, &listLevel{indent: indent, ordered: ordered})
	}
	top := b.listStack[len(b.listStack)-1]
	top.items = append(top.items, item)
	return nil
}

func (b *mdBuilder) uniqueSlug(title string) string {
	base := strings.Trim(nonSlugRe.ReplaceAllString(strings.ToLower(title), "-"), "-")
	if base == "" {
		base = "section"
	}
	if len(base) > 56 {
		base = strings.TrimRight(base[:56], "-")
	}
	count := b.sectionSlugs[base] + 1
	b.sectionSlugs[base] = count
	if count == 1 {
		return base
	}
	return fmt.Sprintf("%s-%d", base, count)
}

func isHorizontalRule(rawLine string) bool {
	var marker byte
	count := 0
	for i := 0; i < len(rawLine); i++ {
		ch := rawLine[i]
		if ch == ' ' || ch == '\t' {
			continue
		}
		if ch != '-' && ch != '*' && ch != '_' {
			return false
		}
		if marker == 0 {
			marker = ch
		} else if ch != marker {
			return false
		}
		count++
	}
	return count >= 3
}

func cleanPlainText(raw string) string {
	unescaped := escapedMdRe.ReplaceAllString(raw, "$1")
	return strings.TrimSpace(html.UnescapeString(unescaped))
}

func appendPlainSegment(runs []contracts.HelpRun, raw, textKind string) ([]contracts.HelpRun, error) {
	if raw == "" {
		return runs, nil
	}
	if rawHTMLRe.MatchString(raw) {
		return nil, fmt.Errorf("raw HTML tags are not allowed in help Markdown")
	}
	txt := html.UnescapeString(escapedMdRe.ReplaceAllString(raw, "$1"))
	if txt != "" {
		runs = append(runs, contracts.HelpRun{Kind: textKind, Text: txt})
	}
	return runs, nil
}

func findClosingStrong(src string, start int) int {
	for i := start; i < len(src); {
		if src[i] == '`' {
			if endTick := strings.IndexByte(src[i+1:], '`'); endTick >= 0 {
				i += 1 + endTick + 1
				continue
			}
		}
		if strings.HasPrefix(src[i:], "**") {
			return i
		}
		i++
	}
	return -1
}

func tryConsumeCode(src string, i int) ([]contracts.HelpRun, int, bool) {
	if src[i] != '`' {
		return nil, 0, false
	}
	endTick := strings.IndexByte(src[i+1:], '`')
	if endTick < 0 {
		return nil, 0, false
	}
	codeText := src[i+1 : i+1+endTick]
	next := i + 1 + endTick + 1
	if codeText == "" {
		return nil, next, true
	}
	return []contracts.HelpRun{{Kind: "code", Text: codeText}}, next, true
}

func tryConsumeStrong(src string, i int) ([]contracts.HelpRun, int, bool, error) {
	if !strings.HasPrefix(src[i:], "**") {
		return nil, 0, false, nil
	}
	closePos := findClosingStrong(src, i+2)
	if closePos <= i+2 {
		return nil, 0, false, nil
	}
	runs, err := parseInlineWithKind(src[i+2:closePos], "strong", false)
	if err != nil {
		return nil, 0, false, err
	}
	return runs, closePos + 2, true, nil
}

func tryConsumeLink(chunk string, i int) ([]contracts.HelpRun, int, bool, error) {
	if chunk[i] != '[' {
		return nil, 0, false, nil
	}
	label, href, nextIdx, ok := matchMarkdownLink(chunk, i)
	if !ok {
		return nil, 0, false, nil
	}
	if rawHTMLRe.MatchString(label) {
		return nil, 0, false, fmt.Errorf("raw HTML tags are not allowed in help Markdown")
	}
	if !strings.HasPrefix(href, "https://") {
		return nil, 0, false, fmt.Errorf("disallowed help link scheme %q (only https:// is allowed)", href)
	}
	txt := cleanPlainText(label)
	if txt == "" {
		return nil, nextIdx, true, nil
	}
	return []contracts.HelpRun{{Kind: "link", Text: txt, Href: href}}, nextIdx, true, nil
}

func tryConsumeInline(src string, i int, allowStrong bool) ([]contracts.HelpRun, int, bool, error) {
	if runs, nextIdx, ok := tryConsumeCode(src, i); ok {
		return runs, nextIdx, true, nil
	}
	if allowStrong {
		if runs, nextIdx, ok, err := tryConsumeStrong(src, i); ok || err != nil {
			return runs, nextIdx, ok, err
		}
	}
	return tryConsumeLink(src, i)
}

func parseInlineWithKind(src, textKind string, allowStrong bool) ([]contracts.HelpRun, error) {
	var runs []contracts.HelpRun
	plainStart := 0
	for i := 0; i < len(src); {
		inlineRuns, nextIdx, ok, err := tryConsumeInline(src, i, allowStrong)
		if err != nil {
			return nil, err
		}
		if !ok {
			i++
			continue
		}
		if runs, err = appendPlainSegment(runs, src[plainStart:i], textKind); err != nil {
			return nil, err
		}
		runs = append(runs, inlineRuns...)
		i, plainStart = nextIdx, nextIdx
	}
	return appendPlainSegment(runs, src[plainStart:], textKind)
}

func parseInlineRuns(src string) ([]contracts.HelpRun, error) {
	runs, err := parseInlineWithKind(src, "text", true)
	if err != nil {
		return nil, err
	}
	return mergeAdjacentTextRuns(runs), nil
}

func matchMarkdownLink(s string, start int) (label, href string, nextIdx int, ok bool) {
	closeBracket := strings.IndexByte(s[start+1:], ']')
	if closeBracket < 0 {
		return "", "", 0, false
	}
	mid := start + 1 + closeBracket
	if mid+1 >= len(s) || s[mid+1] != '(' {
		return "", "", 0, false
	}
	closeParen := strings.IndexByte(s[mid+2:], ')')
	if closeParen < 0 {
		return "", "", 0, false
	}
	label = s[start+1 : mid]
	href = strings.TrimSpace(s[mid+2 : mid+2+closeParen])
	if href == "" {
		return "", "", 0, false
	}
	return label, href, mid + 2 + closeParen + 1, true
}

func mergeAdjacentTextRuns(in []contracts.HelpRun) []contracts.HelpRun {
	if len(in) <= 1 {
		return in
	}
	out := make([]contracts.HelpRun, 0, len(in))
	for _, r := range in {
		if r.Text == "" {
			continue
		}
		if r.Kind == "text" && len(out) > 0 && out[len(out)-1].Kind == "text" {
			out[len(out)-1].Text += r.Text
			continue
		}
		out = append(out, r)
	}
	return out
}
