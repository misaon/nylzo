package console

// The Windows console echoes typed keys only while a read with echo runs, so nothing typed ahead shows.
func hideEcho(int) error { return nil }
