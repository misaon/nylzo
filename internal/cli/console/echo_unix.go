//go:build !windows

package console

import "golang.org/x/sys/unix"

func hideEcho(descriptor int) error {
	state, err := unix.IoctlGetTermios(descriptor, readTermios)
	if err != nil {
		return err
	}
	state.Lflag &^= unix.ECHO
	return unix.IoctlSetTermios(descriptor, writeTermios, state)
}
