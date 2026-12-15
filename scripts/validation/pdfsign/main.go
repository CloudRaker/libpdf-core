// The command line of github.com/digitorus/pdfsign, which has no main package.
package main

import (
	"os"

	"github.com/digitorus/pdfsign/cli"
)

func main() {
	if len(os.Args) < 2 {
		cli.Usage()
		os.Exit(1)
	}

	switch os.Args[1] {
	case "sign":
		cli.SignCommand()
	case "verify":
		cli.VerifyCommand()
	default:
		cli.Usage()
		os.Exit(1)
	}
}
