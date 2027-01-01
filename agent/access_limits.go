package main

import (
	"fmt"
	"sort"
	"strconv"
)

// A listener may have an account quota and one rule quota for that same
// account. Rule IDs and user IDs are separate namespaces.
type accessLimitOwner struct {
	user, rule int
}

type accessLimitIndex struct {
	users, rules map[int]bool
	ports        map[string]accessLimitOwner
}

func newAccessLimitIndex() accessLimitIndex {
	return accessLimitIndex{map[int]bool{}, map[int]bool{}, map[string]accessLimitOwner{}}
}

func (idx accessLimitIndex) register(user, rule, limit int) error {
	seen, id := idx.users, user
	if rule != 0 {
		seen, id = idx.rules, rule
	}
	if user <= 0 || rule < 0 || limit < 0 || seen[id] || len(seen) >= 5000 {
		return fmt.Errorf("invalid or duplicate access limit user=%d rule=%d", user, rule)
	}
	seen[id] = true
	return nil
}

func (idx accessLimitIndex) normalizePorts(user, rule int, tcp, udp *[]int) error {
	for _, group := range []struct {
		proto string
		ports *[]int
	}{{"tcp", tcp}, {"udp", udp}} {
		unique := map[int]bool{}
		for _, port := range *group.ports {
			key := group.proto + ":" + strconv.Itoa(port)
			owner := idx.ports[key]
			if port < 1 || port > 65535 || (owner.user != 0 && owner.user != user) ||
				(rule != 0 && owner.rule != 0 && owner.rule != rule) {
				return fmt.Errorf("invalid or overlapping access-limit port=%s", key)
			}
			owner.user = user
			if rule != 0 {
				owner.rule = rule
			}
			idx.ports[key], unique[port] = owner, true
		}
		ports := make([]int, 0, len(unique))
		for port := range unique {
			ports = append(ports, port)
		}
		sort.Ints(ports)
		*group.ports = ports
	}
	return nil
}

func accessLimitLess(userA, ruleA, userB, ruleB int) bool {
	if userA != userB {
		return userA < userB
	}
	return ruleA < ruleB
}
