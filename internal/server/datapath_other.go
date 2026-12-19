//go:build !windows

package server

func sqliteURIPath(name string) string {
	return name
}

// namedAsStored reports whether each element of urlPath, under root, names
// its file as the disk stores it. Here a file has the one name; a disk that
// ignores case is left to the checks that go by name, which ignore it too.
func namedAsStored(root, urlPath string) bool {
	return true
}
