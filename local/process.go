package main

import (
	"bytes"
	"io"
	"strconv"
	"sync"
	"unicode/utf8"
)

const (
	outputHeadBytes = 256 << 10
	outputTailBytes = maxOutput - outputHeadBytes
)

type processSpec struct {
	Exe    string
	Args   []string
	Dir    string
	Env    []string
	Output io.Writer
}

type managedProcess interface {
	Wait() (exitCode int, err error)
	Kill() error
	Close() error
	Pid() int
}

// limitedOutput retains the first headLimit bytes (default 256 KiB) and a circular
// tail ring of the last tailLimit bytes (default 1.75 MiB), totaling 2 MiB.
// Snapshots align on UTF-8 rune boundaries so truncation never splits multi-byte runes.
type limitedOutput struct {
	mu        sync.Mutex
	headLimit int
	tailLimit int

	head      []byte
	tail      []byte
	tailPos   int
	tailFull  bool
	dropped   int64
	truncated bool

	// Opaque write generation, with a lazily allocated notification.
	outputCursor  uint64
	outputChanged chan struct{}
}

func (b *limitedOutput) limitsLocked() (int, int) {
	headCap := b.headLimit
	tailCap := b.tailLimit
	if headCap <= 0 && tailCap <= 0 {
		return outputHeadBytes, outputTailBytes
	}
	if headCap < 0 {
		headCap = 0
	}
	if tailCap < 0 {
		tailCap = 0
	}
	return headCap, tailCap
}

func (b *limitedOutput) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	total := len(p)
	if total == 0 {
		return 0, nil
	}
	b.outputCursor++
	if b.outputChanged != nil {
		close(b.outputChanged)
		b.outputChanged = nil
	}
	headCap, tailCap := b.limitsLocked()
	rem := p

	if len(b.head) < headCap {
		take := headCap - len(b.head)
		if take > len(rem) {
			take = len(rem)
		}
		b.head = append(b.head, rem[:take]...)
		rem = rem[take:]
	}
	if len(rem) == 0 {
		return total, nil
	}
	if tailCap == 0 {
		b.dropped += int64(len(rem))
		b.truncated = true
		return total, nil
	}

	// Fast path: incoming write alone fills or exceeds the entire tail ring.
	if len(rem) >= tailCap {
		prevTailLen := len(b.tail)
		if b.tailFull {
			prevTailLen = tailCap
		}
		if droppedDelta := prevTailLen + len(rem) - tailCap; droppedDelta > 0 {
			b.dropped += int64(droppedDelta)
			b.truncated = true
		}
		if len(b.tail) != tailCap {
			b.tail = make([]byte, tailCap)
		}
		copy(b.tail, rem[len(rem)-tailCap:])
		b.tailPos = 0
		b.tailFull = true
		return total, nil
	}

	if !b.tailFull {
		space := tailCap - len(b.tail)
		if len(rem) <= space {
			b.tail = append(b.tail, rem...)
			if len(b.tail) == tailCap {
				b.tailFull = true
				b.tailPos = 0
			}
			return total, nil
		}
		// Fill remaining flat capacity, then wrap the rest into the start of the ring.
		b.tail = append(b.tail, rem[:space]...)
		rem = rem[space:]
		b.tailFull = true
		b.tailPos = 0
	}

	// Ring is full: overwrite oldest bytes starting at tailPos.
	b.dropped += int64(len(rem))
	b.truncated = true
	first := tailCap - b.tailPos
	if first >= len(rem) {
		copy(b.tail[b.tailPos:], rem)
		b.tailPos = (b.tailPos + len(rem)) % tailCap
	} else {
		copy(b.tail[b.tailPos:], rem[:first])
		rest := rem[first:]
		copy(b.tail[0:], rest)
		b.tailPos = len(rest) % tailCap
	}
	return total, nil
}

// trimTrailingIncompleteUTF8 trims up to 3 trailing bytes if they form an incomplete UTF-8 sequence.
func trimTrailingIncompleteUTF8(p []byte) []byte {
	n := len(p)
	if n == 0 {
		return p
	}
	start := n - 1
	minStart := n - utf8.UTFMax
	if minStart < 0 {
		minStart = 0
	}
	for start > minStart && !utf8.RuneStart(p[start]) {
		start--
	}
	if !utf8.RuneStart(p[start]) {
		// Entire suffix consists of orphan continuation bytes.
		return p[:start]
	}
	if !utf8.FullRune(p[start:]) {
		return p[:start]
	}
	return p
}

// trimLeadingUTF8Continuation advances past any leading UTF-8 continuation bytes so the slice
// starts on a valid UTF-8 rune boundary.
func trimLeadingUTF8Continuation(p []byte) []byte {
	i := 0
	for i < len(p) && !utf8.RuneStart(p[i]) {
		i++
	}
	return p[i:]
}

func (b *limitedOutput) Snapshot() (string, bool) {
	text, cut, _ := b.snapshotWithCursor()
	return text, cut
}
func (b *limitedOutput) snapshotWithCursor() (string, bool, uint64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	text, cut := b.snapshotLocked()
	return text, cut, b.outputCursor
}
func (b *limitedOutput) watchAfter(cursor uint64) (bool, <-chan struct{}) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.outputCursor != cursor {
		return true, nil
	}
	if b.outputChanged == nil {
		b.outputChanged = make(chan struct{})
	}
	return false, b.outputChanged
}
func (b *limitedOutput) snapshotLocked() (string, bool) {
	if !b.truncated {
		var buf bytes.Buffer
		buf.Grow(len(b.head) + len(b.tail))
		buf.Write(b.head)
		if b.tailFull {
			buf.Write(b.tail[b.tailPos:])
			buf.Write(b.tail[:b.tailPos])
		} else {
			buf.Write(b.tail)
		}
		return string(trimTrailingIncompleteUTF8(buf.Bytes())), false
	}

	headCap, tailCap := b.limitsLocked()
	head := trimTrailingIncompleteUTF8(b.head)
	rawTail := make([]byte, 0, len(b.tail))
	if b.tailFull {
		rawTail = append(rawTail, b.tail[b.tailPos:]...)
		rawTail = append(rawTail, b.tail[:b.tailPos]...)
	} else {
		rawTail = append(rawTail, b.tail...)
	}

	marker := "\n... [truncated " + strconv.FormatInt(b.dropped, 10) + " bytes] ...\n"
	maxTotal := headCap + tailCap
	tail := rawTail
	if len(head)+len(marker)+len(tail) > maxTotal {
		// Reserve space for the marker from the beginning of the tail so the latest output stays intact.
		allowedTail := maxTotal - len(head) - len(marker)
		if allowedTail > 0 && allowedTail < len(tail) {
			tail = tail[len(tail)-allowedTail:]
		} else if allowedTail <= 0 {
			marker = ""
			allowedTail = maxTotal - len(head)
			if allowedTail < 0 {
				allowedTail = 0
			}
			if allowedTail < len(tail) {
				tail = tail[len(tail)-allowedTail:]
			}
		}
	}
	tail = trimLeadingUTF8Continuation(tail)
	tail = trimTrailingIncompleteUTF8(tail)

	var out bytes.Buffer
	out.Grow(len(head) + len(marker) + len(tail))
	out.Write(head)
	if marker != "" {
		out.WriteString(marker)
	}
	out.Write(tail)
	return out.String(), true
}

func (b *limitedOutput) String() string {
	text, _ := b.Snapshot()
	return text
}

func (b *limitedOutput) Truncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

func (b *limitedOutput) Dropped() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.dropped
}
