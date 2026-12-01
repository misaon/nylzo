package console

import (
	"errors"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"golang.org/x/term"

	"github.com/misaon/nylzo/internal/cli/stopsignal"
)

var ErrNoTerminal = errors.New("no terminal to ask on")

type Terminal interface {
	StdinIsTerminal() bool
	StdoutIsTerminal() bool
	ReadSecret(prompt string) ([]byte, error)
}

type terminalFiles struct {
	input  *os.File
	output *os.File
}

type System struct {
	stdin  *os.File
	stdout *os.File
	open   func() (terminalFiles, error)
	end    func(os.Signal)
}

func NewSystem(stdin, stdout *os.File) *System {
	return &System{stdin: stdin, stdout: stdout, open: openTerminal, end: stopsignal.Exit}
}

func (s *System) StdinIsTerminal() bool {
	return term.IsTerminal(int(s.stdin.Fd()))
}

func (s *System) StdoutIsTerminal() bool {
	return term.IsTerminal(int(s.stdout.Fd()))
}

// ReadSecret hides the echo before it shows the prompt, so keys typed right after the prompt never appear. On a stop
// signal it restores the echo before the process ends by that signal.
func (s *System) ReadSecret(prompt string) ([]byte, error) {
	files, err := s.open()
	if err != nil {
		return nil, ErrNoTerminal
	}
	input, output := files.input, files.output
	defer input.Close()
	if output != input {
		defer output.Close()
	}
	descriptor := int(input.Fd())
	state, err := term.GetState(descriptor)
	if err != nil {
		return nil, ErrNoTerminal
	}
	defer term.Restore(descriptor, state) //nolint:errcheck // the read error matters more than a failed restore
	err = hideEcho(descriptor)
	if err != nil {
		return nil, err
	}
	interrupted := make(chan os.Signal, 1)
	stopsignal.Notify(interrupted, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(interrupted)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case received := <-interrupted:
			_ = term.Restore(descriptor, state)
			fmt.Fprintln(output)
			s.end(received)
		case <-done:
		}
	}()
	fmt.Fprint(output, prompt)
	secret, err := term.ReadPassword(descriptor)
	fmt.Fprintln(output)
	return secret, err
}
