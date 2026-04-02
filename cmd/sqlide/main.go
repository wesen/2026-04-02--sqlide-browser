package main

import (
	"encoding/json"
	"strings"
	"syscall/js"
)

type statement struct {
	Text   string `json:"text"`
	Start  int    `json:"start"`
	End    int    `json:"end"`
	Kind   string `json:"kind"`
	Line   int    `json:"line"`
	Column int    `json:"column"`
}

func main() {
	api := js.Global().Get("Object").New()
	api.Set("splitScript", js.FuncOf(splitScriptJS))
	api.Set("pickStatement", js.FuncOf(pickStatementJS))
	api.Set("starterSQL", js.FuncOf(starterSQLJS))
	js.Global().Set("sqlideGo", api)
	select {}
}

func starterSQLJS(_ js.Value, _ []js.Value) any {
	return strings.TrimSpace(`-- Little browser SQL IDE demo.
-- Ctrl/Cmd + Enter runs the current statement.
-- Shift + Ctrl/Cmd + Enter runs the whole script.

create table if not exists projects (
  id integer primary key,
  name text not null,
  owner text not null,
  status text not null,
  budget integer not null,
  created_at text not null default (date('now'))
);

insert into projects (name, owner, status, budget)
values
  ('Aurora', 'Mina', 'active', 240000),
  ('Borealis', 'Jae', 'planning', 125000),
  ('Comet', 'Riley', 'paused', 90000)
on conflict do nothing;

select id, name, owner, status, budget
from projects
order by id;
`)
}

func splitScriptJS(_ js.Value, args []js.Value) any {
	if len(args) == 0 {
		return "[]"
	}
	stmts := splitStatements(args[0].String())
	b, err := json.Marshal(stmts)
	if err != nil {
		return "[]"
	}
	return string(b)
}

func pickStatementJS(_ js.Value, args []js.Value) any {
	if len(args) == 0 {
		return ""
	}
	script := args[0].String()
	start := 0
	end := 0
	if len(args) > 1 {
		start = args[1].Int()
	}
	if len(args) > 2 {
		end = args[2].Int()
	} else {
		end = start
	}
	stmt, ok := pickStatement(script, start, end)
	if !ok {
		return ""
	}
	b, err := json.Marshal(stmt)
	if err != nil {
		return ""
	}
	return string(b)
}

func pickStatement(script string, start, end int) (statement, bool) {
	if start < 0 {
		start = 0
	}
	if end < 0 {
		end = 0
	}
	if end < start {
		start, end = end, start
	}
	if start > len(script) {
		start = len(script)
	}
	if end > len(script) {
		end = len(script)
	}

	if end > start {
		selected := strings.TrimSpace(script[start:end])
		if selected == "" {
			return statement{}, false
		}
		stmt := splitStatements(selected)
		if len(stmt) > 0 {
			return stmt[0], true
		}
		return statement{
			Text:   selected,
			Start:  start,
			End:    end,
			Kind:   classify(selected),
			Line:   1,
			Column: 1,
		}, true
	}

	stmts := splitStatements(script)
	if len(stmts) == 0 {
		return statement{}, false
	}

	for _, stmt := range stmts {
		if start >= stmt.Start && start <= stmt.End {
			return stmt, true
		}
	}

	for _, stmt := range stmts {
		if stmt.Start >= start {
			return stmt, true
		}
	}

	return stmts[len(stmts)-1], true
}

func splitStatements(script string) []statement {
	var stmts []statement
	start := -1
	stmtLine, stmtCol := 1, 1
	line, col := 1, 1
	mode := modeNormal

	flush := func(end int) {
		if start < 0 || end < start {
			return
		}
		trimmed := strings.TrimSpace(script[start:end])
		if trimmed == "" {
			start = -1
			return
		}
		stmts = append(stmts, statement{
			Text:   trimmed,
			Start:  start,
			End:    end,
			Kind:   classify(trimmed),
			Line:   stmtLine,
			Column: stmtCol,
		})
		start = -1
	}

	for i := 0; i < len(script); i++ {
		ch := script[i]
		next := byte(0)
		if i+1 < len(script) {
			next = script[i+1]
		}

		switch mode {
		case modeLineComment:
			if ch == '\n' {
				mode = modeNormal
			}
			line, col = advancePosition(ch, line, col)
			continue
		case modeBlockComment:
			if ch == '*' && next == '/' {
				line, col = advancePosition(ch, line, col)
				i++
				line, col = advancePosition('/', line, col)
				mode = modeNormal
				continue
			}
			line, col = advancePosition(ch, line, col)
			continue
		case modeSingleQuote:
			if ch == '\'' {
				if next == '\'' {
					line, col = advancePosition(ch, line, col)
					i++
					line, col = advancePosition(next, line, col)
					continue
				}
				mode = modeNormal
			}
			line, col = advancePosition(ch, line, col)
			continue
		case modeDoubleQuote:
			if ch == '"' {
				mode = modeNormal
			}
			line, col = advancePosition(ch, line, col)
			continue
		case modeBacktick:
			if ch == '`' {
				mode = modeNormal
			}
			line, col = advancePosition(ch, line, col)
			continue
		case modeBracket:
			if ch == ']' {
				mode = modeNormal
			}
			line, col = advancePosition(ch, line, col)
			continue
		}

		if start == -1 {
			if isSpace(ch) {
				line, col = advancePosition(ch, line, col)
				continue
			}
			if ch == '-' && next == '-' {
				mode = modeLineComment
				line, col = advancePosition(ch, line, col)
				i++
				line, col = advancePosition(next, line, col)
				continue
			}
			if ch == '/' && next == '*' {
				mode = modeBlockComment
				line, col = advancePosition(ch, line, col)
				i++
				line, col = advancePosition(next, line, col)
				continue
			}
			start = i
			stmtLine = line
			stmtCol = col
		}

		switch {
		case ch == '\'' :
			mode = modeSingleQuote
		case ch == '"':
			mode = modeDoubleQuote
		case ch == '`':
			mode = modeBacktick
		case ch == '[':
			mode = modeBracket
		case ch == '-' && next == '-':
			mode = modeLineComment
			line, col = advancePosition(ch, line, col)
			i++
			line, col = advancePosition(next, line, col)
			continue
		case ch == '/' && next == '*':
			mode = modeBlockComment
			line, col = advancePosition(ch, line, col)
			i++
			line, col = advancePosition(next, line, col)
			continue
		case ch == ';':
			line, col = advancePosition(ch, line, col)
			flush(i + 1)
			continue
		}

		line, col = advancePosition(ch, line, col)
	}

	flush(len(script))
	return stmts
}

func classify(sql string) string {
	trimmed := strings.TrimSpace(sql)
	if trimmed == "" {
		return "unknown"
	}
	upper := strings.ToUpper(trimmed)
	fields := strings.Fields(upper)
	if len(fields) == 0 {
		return "unknown"
	}
	first := fields[0]
	if first == "WITH" && len(fields) > 1 {
		return strings.ToLower(fields[1])
	}
	return strings.ToLower(first)
}

func advancePosition(ch byte, line, col int) (int, int) {
	if ch == '\n' {
		return line + 1, 1
	}
	return line, col + 1
}

func isSpace(ch byte) bool {
	switch ch {
	case ' ', '\t', '\n', '\r', '\f', '\v':
		return true
	default:
		return false
	}
}

type parseMode int

const (
	modeNormal parseMode = iota
	modeLineComment
	modeBlockComment
	modeSingleQuote
	modeDoubleQuote
	modeBacktick
	modeBracket
)
