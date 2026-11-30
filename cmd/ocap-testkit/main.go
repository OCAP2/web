package main

import (
	"fmt"
	"os"

	"github.com/OCAP2/web/internal/testkit"
)

var osExit = os.Exit

func main() {
	if err := testkit.Run(os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		osExit(1)
	}
}
